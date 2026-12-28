// pg-cursor 无官方类型包；这里只声明本工程用到的构造与 read/close 签名。
declare module "pg-cursor" {
  export default class Cursor {
    constructor(
      text: string,
      values?: unknown[],
      config?: { rowMode?: "array"; types?: unknown }
    );
    read(rowCount: number): Promise<any[]>;
    close(): Promise<void>;
  }
}
