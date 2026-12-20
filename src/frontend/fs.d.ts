interface FileSystemHandlePermissionDescriptor { mode?: "read" | "readwrite" }
interface FileSystemHandle {
  readonly kind: "file" | "directory";
  readonly name: string;
  queryPermission?(d?: FileSystemHandlePermissionDescriptor): Promise<PermissionState>;
  requestPermission?(d?: FileSystemHandlePermissionDescriptor): Promise<PermissionState>;
}
interface FileSystemWritableFileStream {
  write(data: Blob | string | BufferSource): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
}
interface FileSystemFileHandle extends FileSystemHandle {
  createWritable(opts?: { keepExistingData?: boolean }): Promise<FileSystemWritableFileStream>;
  getFile(): Promise<File>;
}
interface FileSystemDirectoryHandle extends FileSystemHandle {
  getFileHandle(name: string, opts?: { create?: boolean }): Promise<FileSystemFileHandle>;
}
interface ShowSaveFilePickerOptions {
  suggestedName?: string;
  types?: { description: string; accept: Record<string, string[]> }[];
  excludeAcceptAllOption?: boolean;
}
interface Window {
  showSaveFilePicker?(opts?: ShowSaveFilePickerOptions): Promise<FileSystemFileHandle>;
  showDirectoryPicker?(opts?: { mode?: "read" | "readwrite" }): Promise<FileSystemDirectoryHandle>;
}
