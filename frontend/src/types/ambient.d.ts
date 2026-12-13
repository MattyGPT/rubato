/// <reference types="vite/client" />

declare module 'svg-to-pdfkit' {
  interface SvgToPdfOptions {
    width?: number;
    height?: number;
    preserveAspectRatio?: string;
    useCSS?: boolean;
    fontCallback?: (
      family: string,
      bold: boolean,
      italic: boolean,
      fontOptions?: Record<string, unknown>,
    ) => string;
    assumePt?: boolean;
    precision?: number;
  }

  function SVGtoPDF(
    doc: unknown,
    svg: string | Element,
    x?: number,
    y?: number,
    options?: SvgToPdfOptions,
  ): void;

  export default SVGtoPDF;
}

declare module 'pdfkit/js/pdfkit.standalone.js' {
  const PDFDocument: new (options?: Record<string, unknown>) => any;
  export default PDFDocument;
}
