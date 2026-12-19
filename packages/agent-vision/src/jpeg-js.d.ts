declare module "jpeg-js" {
  export interface DecodeOptions {
    colorTransform?: boolean;
    useTArray?: boolean;
    formatAsRGBA?: boolean;
    tolerantDecoding?: boolean;
    maxResolutionInMP?: number;
    maxMemoryUsageInMB?: number;
  }

  export interface DecodedJpeg {
    width: number;
    height: number;
    data: Uint8Array;
  }

  export interface EncodeOptions {
    width: number;
    height: number;
    data: Uint8Array;
  }

  export interface EncodedJpeg {
    width: number;
    height: number;
    data: Uint8Array;
  }

  export function decode(jpegData: Uint8Array | ArrayBuffer | number[], opts?: DecodeOptions): DecodedJpeg;
  export function encode(imageData: EncodeOptions, quality?: number): EncodedJpeg;

  const jpeg: {
    decode: typeof decode;
    encode: typeof encode;
  };
  export default jpeg;
}
