export class SseLineDecoder {
  private readonly decoder = new TextDecoder("utf-8", { fatal: true });
  private pending = "";
  private skipLf = false;

  *push(bytes?: Uint8Array): IterableIterator<string> {
    let text: string;
    try {
      text = this.decoder.decode(bytes, { stream: bytes !== undefined });
    } catch {
      throw new Error("Qoder server error: malformed UTF-8 in response stream");
    }
    if (text) {
      if (this.skipLf && text.startsWith("\n")) text = text.slice(1);
      this.skipLf = text.endsWith("\r");
    }
    let start = 0;
    for (const end of text.matchAll(/\r\n?|\n/g)) {
      const line = this.pending + text.slice(start, end.index);
      this.pending = "";
      start = end.index + end[0].length;
      yield line;
    }
    this.pending += text.slice(start);
    // Qoder may omit the line ending after the final envelope or sentinel.
    if (bytes === undefined && this.pending) yield this.pending;
  }
}
