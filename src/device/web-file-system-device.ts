/**
 * (c) 2026, Micro:bit Educational Foundation and contributors
 *
 * SPDX-License-Identifier: MIT
 */
import {
  BoardVersion,
  ConnectionStatus,
  ConnectionStatusChange,
  FlashDataSource,
  FlashOptions,
  ProgressStage,
} from "@microbit/microbit-connection";
import { MicrobitUSBConnection } from "@microbit/microbit-connection/usb";
import { CircuitPythonLibraryError } from "./circuitpython-library-error";
import type { CircuitPythonLibraryPlan } from "./circuitpython-libraries";
import libraryCatalog from "./libraries/catalog.json";
import { Logging } from "../logging/logging";
import { SimpleEventTarget } from "./simple-event-target";

export type CircuitPythonErrorCode =
  | "unsupported"
  | "connect"
  | "not-connected"
  | "directory"
  | "wrong-directory"
  | "write"
  | "filesystem-state"
  | "permission"
  | "storage-full"
  | "library"
  | "sync"
  | "start"
  | "repl";

type FileWriteOperation =
  | "open-file"
  | "read-file"
  | "create-writer"
  | "write-file"
  | "close-file"
  | "remove-file";

export const circuitPythonTransferPhases = [
  "libraries",
  "board",
  "files",
  "flush",
  "start",
] as const;
export type CircuitPythonTransferPhase =
  typeof circuitPythonTransferPhases[number];
export interface CircuitPythonTransferProgress {
  phase: CircuitPythonTransferPhase;
  completed?: number;
  total?: number;
}
export interface CircuitPythonFlashOptions extends FlashOptions {
  transferProgress?: (progress: CircuitPythonTransferProgress) => void;
}

interface FileWriteDetails {
  fileName: string;
  operation: FileWriteOperation;
}

export class CircuitPythonError extends Error {
  constructor(
    readonly code: CircuitPythonErrorCode,
    readonly cause?: unknown,
    readonly file?: FileWriteDetails,
    readonly moduleName?: string
  ) {
    super(code);
  }
}

function fileError(
  cause: unknown,
  fileName: string,
  operation: FileWriteOperation
): CircuitPythonError {
  let code: CircuitPythonErrorCode = "write";
  if (cause instanceof DOMException) {
    switch (cause.name) {
      case "NoModificationAllowedError":
        code = "filesystem-state";
        break;
      case "NotAllowedError":
      case "SecurityError":
        code = "permission";
        break;
      case "QuotaExceededError":
        code = "storage-full";
        break;
    }
  }
  return new CircuitPythonError(code, cause, { fileName, operation });
}

interface WebFileSystemEventMap {
  status: ConnectionStatusChange;
  flash: void;
  serialdata: { data: string };
  serialreset: void;
}

// senseBox MCU-S2 firmware uses one PID for each supported USB interface mode.
// Keeping all three accepts its firmware variants without exposing unrelated
// Espressif, Bluetooth, modem and debug ports in the browser chooser.
const senseBoxSerialFilters: SerialPortFilter[] = [
  { usbVendorId: 0x303a, usbProductId: 0x81b8 },
  { usbVendorId: 0x303a, usbProductId: 0x81b9 },
  { usbVendorId: 0x303a, usbProductId: 0x81ba },
];

/** One serial connection for the console and a remembered CIRCUITPY directory. */
export class WebFileSystemConnection
  extends SimpleEventTarget<WebFileSystemEventMap>
  implements MicrobitUSBConnection
{
  readonly type = "usb" as const;
  status: ConnectionStatus = ConnectionStatus.NoAuthorizedDevice;
  private directoryHandle: FileSystemDirectoryHandle | undefined;
  private port: SerialPort | undefined;
  private reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  private reading: Promise<void> | undefined;
  private connecting = false;
  private flashing = false;
  private serialResponses = new Set<(event: { data: string }) => void>();
  private writes: Promise<void> = Promise.resolve();

  constructor(
    private options: {
      logging: Logging;
      files: () => Promise<Record<string, Uint8Array>>;
      libraryFiles?: (
        project: Record<string, Uint8Array>,
        directory: FileSystemDirectoryHandle
      ) => Promise<Record<string, Uint8Array> | CircuitPythonLibraryPlan>;
      flushHostFiles?: (
        directory: FileSystemDirectoryHandle,
        entries: [string, Uint8Array][],
        removed?: string[]
      ) => Promise<void>;
    }
  ) {
    super();
  }

  async initialize(): Promise<void> {}

  async checkAvailability() {
    return "serial" in navigator && "showDirectoryPicker" in window
      ? ("available" as const)
      : ("unsupported" as const);
  }

  dispose(): void {
    void this.disconnect().catch((e) =>
      this.options.logging.error("Disconnect failed", e)
    );
  }

  /** Connecting never reads or writes project files. Call from a user gesture. */
  async connect(): Promise<void> {
    if (this.port || this.connecting) return;
    if (!("serial" in navigator)) throw new CircuitPythonError("unsupported");
    this.connecting = true;
    try {
      const port = await navigator.serial.requestPort({
        filters: senseBoxSerialFilters,
      });
      await port.open({ baudRate: 115200 });
      this.port = port;
      this.dispatchEvent("serialreset");
      this.setStatus(ConnectionStatus.Connected);
      this.reading = this.readSerial(port);
    } catch (e) {
      if (e instanceof DOMException && e.name === "NotFoundError") return;
      throw new CircuitPythonError("connect", e);
    } finally {
      this.connecting = false;
    }
  }

  private async readSerial(port: SerialPort): Promise<void> {
    try {
      while (port.readable) {
        const reader = port.readable.getReader();
        this.reader = reader;
        const decoder = new TextDecoder();
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) return;
            const event = { data: decoder.decode(value, { stream: true }) };
            for (const listener of this.serialResponses) listener(event);
            this.dispatchEvent("serialdata", event);
          }
        } finally {
          reader.releaseLock();
          this.reader = undefined;
        }
      }
    } catch (e) {
      this.options.logging.error("Serial connection lost", e);
    } finally {
      if (this.port === port) {
        this.port = undefined;
        this.directoryHandle = undefined;
        this.setStatus(ConnectionStatus.Disconnected);
        await port.close().catch(() => {});
      }
    }
  }

  get hasDirectory(): boolean {
    return !!this.directoryHandle;
  }

  /** The native picker must run directly inside the dialog button's gesture. */
  async selectDirectory(): Promise<boolean> {
    try {
      const directory = await window.showDirectoryPicker({
        mode: "readwrite",
        id: "circuitpy",
      });
      // Chromium does not expose Windows drive-root names consistently. Depending
      // on its version and the picker view, this can be the volume label, a drive
      // letter or another shell display name. The marker contents are therefore
      // the authoritative identity check.
      if (directory.kind !== "directory") {
        throw new CircuitPythonError("wrong-directory");
      }
      let marker: File;
      try {
        marker = await (
          await directory.getFileHandle("boot_out.txt")
        ).getFile();
      } catch {
        throw new CircuitPythonError("wrong-directory");
      }
      if (!(await marker.text()).includes("CircuitPython")) {
        throw new CircuitPythonError("wrong-directory");
      }
      this.directoryHandle = directory;
      return true;
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") return false;
      if (e instanceof CircuitPythonError) throw e;
      throw new CircuitPythonError("directory", e);
    }
  }

  getBoardVersion(): BoardVersion {
    return "V2";
  }

  /** Wait for the REPL before writing, so auto-reload cannot run half a project. */
  private async enterRepl(): Promise<void> {
    let output = "";
    let listener: (event: { data: string }) => void;
    let timer: ReturnType<typeof setTimeout>;
    let retryTimer: ReturnType<typeof setTimeout>;
    let waiting = true;
    const prompt = new Promise<void>((resolve, reject) => {
      listener = ({ data }) => {
        output = (output + data).slice(-256);
        if (output.includes(">>> ")) {
          waiting = false;
          resolve();
        }
      };
      this.serialResponses.add(listener);
      timer = setTimeout(() => {
        waiting = false;
        reject(new CircuitPythonError("repl"));
      }, 3000);
      const interrupt = async () => {
        if (!waiting) return;
        try {
          // CircuitPython can discard queued input while stopping a program or
          // initializing the REPL. Retry until its prompt arrives, including
          // after a previous transfer restarted code.py. Never reboot here.
          await this.writeSerial("\x03\x03\x02");
          if (waiting) retryTimer = setTimeout(() => void interrupt(), 500);
        } catch (error) {
          waiting = false;
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      };
      void interrupt();
    });
    try {
      await prompt;
      await this.writes;
    } finally {
      waiting = false;
      clearTimeout(timer!);
      clearTimeout(retryTimer!);
      this.serialResponses.delete(listener!);
    }
  }

  async flash(
    _dataSource: FlashDataSource,
    options: CircuitPythonFlashOptions
  ): Promise<void> {
    if (this.flashing) return;
    if (!this.port) throw new CircuitPythonError("not-connected");
    if (!this.directoryHandle) throw new CircuitPythonError("directory");
    this.flashing = true;
    this.options.logging.event({ type: "webfilesystem-flash" });
    try {
      options.transferProgress?.({ phase: "libraries" });
      const project = await this.options.files();
      let libraries: Record<string, Uint8Array> = {};
      let managedModules = new Set(Object.keys(libraryCatalog.modules));
      try {
        const prepared = await this.options.libraryFiles?.(
          project,
          this.directoryHandle
        );
        if (prepared && Array.isArray(prepared.modules)) {
          const plan = prepared as CircuitPythonLibraryPlan;
          libraries = plan.files;
          managedModules = new Set(plan.modules);
        } else libraries = (prepared ?? {}) as Record<string, Uint8Array>;
      } catch (cause) {
        throw new CircuitPythonError(
          "library",
          cause,
          undefined,
          cause instanceof CircuitPythonLibraryError ? cause.moduleName : ""
        );
      }
      // User-owned project files take precedence over automatic dependencies.
      const entries = Object.entries({ ...libraries, ...project });
      for (const [name] of entries) {
        if (
          !name
            .split("/")
            .every(
              (part) =>
                part &&
                part !== "." &&
                part !== ".." &&
                !part.includes("\\") &&
                !part.includes("\0")
            )
        )
          throw new CircuitPythonError(
            "write",
            new Error("Invalid project file path"),
            { fileName: name, operation: "open-file" }
          );
      }
      const obsolete = await this.obsoleteLibraryFiles(
        this.directoryHandle,
        new Set(entries.map(([name]) => name)),
        managedModules
      );
      // Write the entry point after its dependencies.
      entries.sort(
        ([a], [b]) => Number(a === "code.py") - Number(b === "code.py")
      );
      options.transferProgress?.({ phase: "board" });
      await this.enterRepl();
      for (const path of obsolete)
        await this.removeObsoletePath(this.directoryHandle, path);
      const removed = obsolete;
      let completed = 0;
      options.transferProgress?.({
        phase: "files",
        completed,
        total: entries.length,
      });
      for (const [name, content] of entries) {
        await this.writeProjectFile(this.directoryHandle, name, content);
        completed++;
        options.progress?.(
          ProgressStage.PartialFlashing,
          completed / entries.length
        );
        options.transferProgress?.({
          phase: "files",
          completed,
          total: entries.length,
        });
      }
      // Equal host bytes may still be dirty in the OS cache, especially after
      // a previous verification timeout or a save through another editor.
      // Flush every required file, while still skipping identical writes.
      options.transferProgress?.({ phase: "flush" });
      if ((entries.length || removed.length) && this.options.flushHostFiles) {
        try {
          await this.options.flushHostFiles(
            this.directoryHandle,
            entries,
            removed
          );
        } catch (cause) {
          this.options.logging.error(
            "Local CircuitPython host flush unavailable",
            cause
          );
        }
      }
      options.transferProgress?.({ phase: "start" });
      await this.restartAfterTransfer();
      options.progress?.(ProgressStage.PartialFlashing, undefined);
      this.options.logging.event({ type: "webfilesystem-flash-complete" });
      this.dispatchEvent("flash");
    } catch (e) {
      // A failed file write needs a fresh directory handle after recovery.
      // Preserve REPL/connection errors without pretending a file write failed.
      if (!(e instanceof CircuitPythonError) || e.file) {
        this.directoryHandle = undefined;
      }
      if (e instanceof CircuitPythonError) throw e;
      throw new CircuitPythonError("write", e);
    } finally {
      this.flashing = false;
    }
  }

  /** Inventory fresh board contents before any mutation; project files win. */
  private async obsoleteLibraryFiles(
    directory: FileSystemDirectoryHandle,
    required: Set<string>,
    managedModules: Set<string>
  ): Promise<string[]> {
    const obsolete: string[] = [];
    const visit = async (
      parent: FileSystemDirectoryHandle,
      prefix: string,
      managed = false
    ): Promise<boolean> => {
      let keep = [...required].some((path) => path.startsWith(prefix));
      for await (const [name, handle] of parent.entries()) {
        const path = prefix + name;
        const isManaged =
          managed ||
          (prefix === "lib/" &&
            managedModules.has(name.replace(/\.(mpy|py)$/, "")));
        if (handle.kind === "directory") {
          if (await visit(handle, path + "/", isManaged)) keep = true;
          else obsolete.push(path);
        } else if (isManaged && !required.has(path)) {
          obsolete.push(path);
        } else {
          keep = true;
        }
      }
      return keep;
    };
    let lib: FileSystemDirectoryHandle | undefined;
    try {
      lib = await directory.getDirectoryHandle("lib");
    } catch (cause) {
      if (!(cause instanceof DOMException) || cause.name !== "NotFoundError")
        throw cause;
    }
    if (lib && !(await visit(lib, "lib/"))) obsolete.push("lib");
    for await (const [name, handle] of directory.entries()) {
      if (
        handle.kind === "file" &&
        ["font5x8.bin", "font5x8.bin.license"].includes(name) &&
        !required.has(name)
      )
        obsolete.push(name);
    }
    return obsolete;
  }

  private async restartAfterTransfer(): Promise<void> {
    let output = "";
    let timer: ReturnType<typeof setTimeout>;
    const listener = ({ data }: { data: string }) => {
      output = (output + data).slice(-16384);
    };
    this.serialResponses.add(listener);
    try {
      // Keep program output visible. This short observation only catches the
      // reported immediate file-load failure; it does not validate user code.
      await Promise.all([
        this.writeSerial("\x04"),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 1000);
        }),
      ]);
      // CircuitPython's translated header and terminal status escape sequences
      // surround file-load errors. A Python traceback instead indicates an error
      // while running the user's code, which remains a console diagnostic.
      const plain = output.replace(
        // eslint-disable-next-line no-control-regex
        /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][\s\S]*?(?:\x07|\x1b\\)/g,
        ""
      );
      const loadError = plain.match(
        /(?:^|\n)code\.py [^\r\n]*:\r?\n\s*OSError: \[Errno 5\][^\r\n]*\r?\n/
      );
      if (loadError) {
        throw new CircuitPythonError("start", new Error(loadError[0].trim()));
      }
    } finally {
      clearTimeout(timer!);
      this.serialResponses.delete(listener);
    }
  }

  private async removeObsoletePath(
    directory: FileSystemDirectoryHandle,
    path: string
  ): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        // Earlier deletions can invalidate Chromium's cached directory state.
        // Reopen from the selected root, never reuse inventory/previous handles.
        const parts = path.split("/");
        let parent = directory;
        for (const part of parts.slice(0, -1))
          parent = await parent.getDirectoryHandle(part);
        await parent.removeEntry(parts[parts.length - 1]);
        return;
      } catch (cause) {
        // A deletion may already have committed before the browser reported a
        // stale handle. A fresh lookup confirms its absence.
        if (cause instanceof DOMException && cause.name === "NotFoundError")
          return;
        if (
          attempt === 2 ||
          !(cause instanceof DOMException) ||
          cause.name !== "InvalidStateError"
        )
          throw fileError(cause, path, "remove-file");
        await new Promise((resolve) =>
          setTimeout(resolve, 100 * (attempt + 1))
        );
      }
    }
  }

  private async writeProjectFile(
    directory: FileSystemDirectoryHandle,
    fileName: string,
    content: Uint8Array
  ): Promise<boolean> {
    let mayHaveChanged = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const changed = await this.writeProjectFileOnce(
          directory,
          fileName,
          content
        );
        return mayHaveChanged || changed;
      } catch (error) {
        // Chromium replaces files through a temporary swap file. On Windows,
        // removable FAT volumes can briefly reject an otherwise valid open,
        // write or replacement while the USB mass-storage state settles. The
        // API reports those failures with generic DOMException names, commonly
        // NotFoundError or UnknownError. Reopen the handles and compare again:
        // close() may have committed the replacement before reporting failure.
        // Permanent filesystem, permission and quota failures have specific
        // error codes and must still be reported immediately.
        if (
          attempt === 2 ||
          !(error instanceof CircuitPythonError) ||
          error.code !== "write" ||
          !(error.cause instanceof DOMException)
        ) {
          throw error;
        }
        mayHaveChanged ||=
          error.file?.operation === "write-file" ||
          error.file?.operation === "close-file";
        await new Promise((resolve) =>
          setTimeout(resolve, 100 * (attempt + 1))
        );
      }
    }
    throw new Error("Unreachable");
  }

  private async writeProjectFileOnce(
    directory: FileSystemDirectoryHandle,
    fileName: string,
    content: Uint8Array
  ): Promise<boolean> {
    let operation: FileWriteOperation = "open-file";
    let writable: FileSystemWritableFileStream | undefined;
    try {
      const parts = fileName.split("/");
      if (
        !parts.every(
          (part) =>
            part &&
            part !== "." &&
            part !== ".." &&
            !part.includes("\\") &&
            !part.includes("\0")
        )
      )
        throw new Error("Invalid project file path");
      let parent = directory;
      for (const part of parts.slice(0, -1))
        parent = await parent.getDirectoryHandle(part, { create: true });
      const leaf = parts[parts.length - 1];
      let present = true;
      let handle: FileSystemFileHandle;
      try {
        handle = await parent.getFileHandle(leaf);
      } catch (cause) {
        if (!(cause instanceof DOMException) || cause.name !== "NotFoundError")
          throw cause;
        present = false;
        handle = await parent.getFileHandle(leaf, { create: true });
      }
      operation = "read-file";
      const existing = await handle.getFile();
      if (present && existing.size === content.length) {
        const bytes = new Uint8Array(await existing.arrayBuffer());
        // Compare the actual target each time: another editor may have changed
        // it since our last transfer. Avoid a replacement save for equal bytes.
        if (
          bytes.length === content.length &&
          bytes.every((byte, index) => byte === content[index])
        )
          return false;
      }
      operation = "create-writer";
      writable = await handle.createWritable();
      operation = "write-file";
      await writable.write(content.slice());
      operation = "close-file";
      await writable.close();
      return true;
    } catch (cause) {
      // Cleanup must not hide the original filesystem error (including close()).
      await writable?.abort().catch(() => {});
      throw fileError(cause, fileName, operation);
    }
  }

  async disconnect(): Promise<void> {
    const port = this.port;
    this.port = undefined;
    this.directoryHandle = undefined;
    try {
      await this.reader?.cancel();
      await this.reading;
      await this.writes.catch(() => {});
      await port?.close();
    } finally {
      this.setStatus(ConnectionStatus.Disconnected);
    }
  }

  clearDevice(): void {
    void this.disconnect().catch((e) =>
      this.options.logging.error("Disconnect failed", e)
    );
  }

  serialWrite(data: string): Promise<void> {
    // Terminal keystrokes must not restart the board during a transfer.
    if (this.flashing) return Promise.resolve();
    return this.writeSerial(data);
  }

  private writeSerial(data: string | Uint8Array): Promise<void> {
    const port = this.port;
    const write = this.writes
      .catch(() => {})
      .then(async () => {
        if (!port?.writable || this.port !== port)
          throw new CircuitPythonError("not-connected");
        const writer = port.writable.getWriter();
        try {
          await writer.write(
            typeof data === "string" ? new TextEncoder().encode(data) : data
          );
        } finally {
          writer.releaseLock();
        }
      });
    this.writes = write;
    return write;
  }

  getDeviceId(): number {
    return 0;
  }
  setRequestDeviceExclusionFilters(): void {}
  getDevice() {
    return undefined;
  }
  async softwareReset(): Promise<void> {
    await this.serialWrite("\x04");
  }

  private setStatus(status: ConnectionStatus) {
    const previousStatus = this.status;
    this.status = status;
    this.dispatchEvent("status", { status, previousStatus });
  }
}
