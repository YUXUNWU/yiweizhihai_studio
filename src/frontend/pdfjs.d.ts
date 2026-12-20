declare module "pdfjs-dist/build/pdf.mjs" {
  export const GlobalWorkerOptions: { workerSrc: string };
  export interface TextContent { items: { str?: string }[] }
  export interface PDFPageProxy { getTextContent(): Promise<TextContent> }
  export interface PDFDocumentProxy {
    numPages: number;
    getPage(n: number): Promise<PDFPageProxy>;
    destroy(): Promise<void>;
  }
  export function getDocument(params: { data: Uint8Array }): { promise: Promise<PDFDocumentProxy> };
}
