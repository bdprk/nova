declare module "qrcode" {
  type QrCodeOptions = {
    width?: number;
    margin?: number;
    color?: { dark?: string; light?: string };
    errorCorrectionLevel?: "low" | "medium" | "quartile" | "high";
    type?: string;
  };

  export function toDataURL(text: string, options?: QrCodeOptions): Promise<string>;

  const qrcode: {
    toDataURL: typeof toDataURL;
  };

  export default qrcode;
}
