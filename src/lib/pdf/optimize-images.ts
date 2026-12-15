import { inflateSync } from 'node:zlib';

import sharp, { type Sharp } from 'sharp';
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFRef,
  type PDFObject,
} from 'pdf-lib';

/**
 * Shrinks the photos inside a template PDF so plans built from it fit in an
 * email.
 *
 * Written because generated plans came out at 5-7 MB against a 5 MB attachment
 * limit. Almost all of the weight was photos in Canva exports: one 1800x1800
 * picture stored LOSSLESSLY (Flate, like a PNG) was 2.9 MB on its own, and the
 * JPEGs were ~200 DPI on a page that is only ever viewed on a screen.
 *
 * So each eligible photo is resized to at most `maxLongEdgePx` and re-encoded as
 * a JPEG. 1700 px is ~150 DPI across the full 11.25 in page width — crisp on a
 * phone or a laptop, and fine printed at home.
 *
 * Deliberately conservative, because these are patient-facing documents and a
 * wrong colour is worse than a big file. An image is LEFT ALONE unless every one
 * of these holds:
 *   - plain 8-bit RGB or greyscale (DeviceRGB/Gray, or an ICC profile of 3 or
 *     1 components) — never CMYK, indexed palettes, spot colours or 16-bit
 *   - a single DCT (JPEG) or Flate filter, with at most a PNG-style predictor
 *   - not itself a mask, and not colour-key masked (lossy JPEG would shift the
 *     keyed colours and punch holes in the wrong places)
 *   - the result is meaningfully smaller than what was there
 * Soft masks (transparency) stay exactly as they were; only the photo under
 * them changes, and the PDF spec lets a mask differ in resolution from its image.
 *
 * Runs on the server at upload time — once per template, not once per plan —
 * and is tested against the real Canva exports in public/templates/originals.
 */

export type OptimizeOptions = {
  /** Longest side, in pixels, after resizing. */
  maxLongEdgePx?: number;
  /** JPEG quality, 1-100. */
  quality?: number;
};

export type OptimizeResult = {
  bytes: Uint8Array;
  before: number;
  after: number;
  imagesOptimized: number;
  imagesSkipped: number;
};

const DEFAULTS: Required<OptimizeOptions> = { maxLongEdgePx: 1700, quality: 80 };

/** Only replace when the new encoding saves at least this fraction. */
const MIN_SAVING = 0.1;

const name = (n: string) => PDFName.of(n);

/** Components for colour spaces this is allowed to touch, else null. */
function channelsFor(colorSpace: PDFObject | undefined): 1 | 3 | null {
  if (colorSpace instanceof PDFName) {
    if (colorSpace === name('DeviceRGB')) return 3;
    if (colorSpace === name('DeviceGray')) return 1;
    return null;
  }

  // [/ICCBased <stream>] — accept only RGB and grey profiles.
  if (colorSpace instanceof PDFArray && colorSpace.size() === 2) {
    if (colorSpace.lookup(0) !== name('ICCBased')) return null;
    const profile = colorSpace.lookup(1);
    if (!(profile instanceof PDFRawStream)) return null;
    const n = profile.dict.lookup(name('N'));
    const components = n instanceof PDFNumber ? n.asNumber() : NaN;
    return components === 3 ? 3 : components === 1 ? 1 : null;
  }

  // Indexed, Separation, DeviceN, Lab, CMYK...: not ours to recompress.
  return null;
}

/** The single filter on a stream, or null if there are none or several. */
function singleFilter(dict: PDFDict): string | null {
  const filter = dict.lookup(name('Filter'));
  if (filter instanceof PDFName) return filter.decodeText();
  if (filter instanceof PDFArray && filter.size() === 1) {
    const only = filter.lookup(0);
    return only instanceof PDFName ? only.decodeText() : null;
  }
  return null;
}

function numberIn(dict: PDFDict | undefined, key: string, fallback: number): number {
  const value = dict?.lookup(name(key));
  return value instanceof PDFNumber ? value.asNumber() : fallback;
}

/** Undoes PNG row filters (Predictor 10-15) on 8-bit samples. */
function undoPngPredictor(data: Uint8Array, columns: number, colors: number): Uint8Array {
  const bpp = colors;
  const rowLength = columns * colors;
  const rows = Math.floor(data.length / (rowLength + 1));
  const out = new Uint8Array(rows * rowLength);
  let previous = new Uint8Array(rowLength);

  for (let r = 0; r < rows; r++) {
    const filterType = data[r * (rowLength + 1)];
    const source = data.subarray(r * (rowLength + 1) + 1, (r + 1) * (rowLength + 1));
    const current = out.subarray(r * rowLength, (r + 1) * rowLength);

    for (let i = 0; i < rowLength; i++) {
      const left = i >= bpp ? current[i - bpp] : 0;
      const up = previous[i];
      const upLeft = i >= bpp ? previous[i - bpp] : 0;
      let value = source[i];

      switch (filterType) {
        case 0:
          break;
        case 1:
          value += left;
          break;
        case 2:
          value += up;
          break;
        case 3:
          value += (left + up) >> 1;
          break;
        case 4: {
          const p = left + up - upLeft;
          const pa = Math.abs(p - left);
          const pb = Math.abs(p - up);
          const pc = Math.abs(p - upLeft);
          value += pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
          break;
        }
        default:
          throw new Error(`Unknown PNG filter type ${filterType}`);
      }

      current[i] = value & 0xff;
    }

    previous = current;
  }

  return out;
}

/** Refs used as masks by other images. Those are left alone. */
function collectMaskRefs(doc: PDFDocument): Set<string> {
  const masks = new Set<string>();

  for (const [, object] of doc.context.enumerateIndirectObjects()) {
    if (!(object instanceof PDFRawStream)) continue;
    for (const key of ['SMask', 'Mask']) {
      const value = object.dict.get(name(key));
      if (value instanceof PDFRef) masks.add(value.toString());
    }
  }

  return masks;
}

type Decoded = { input: Sharp; channels: 1 | 3 };

/** Turns one image stream into something sharp can read, or null to skip it. */
async function decode(stream: PDFRawStream): Promise<Decoded | null> {
  const dict = stream.dict;

  if (dict.lookup(name('ImageMask'))?.toString() === 'true') return null;
  if (dict.has(name('Decode'))) return null;
  if (dict.lookup(name('Mask')) instanceof PDFArray) return null; // colour-key masking
  if (numberIn(dict, 'BitsPerComponent', 8) !== 8) return null;

  const channels = channelsFor(dict.lookup(name('ColorSpace')));
  if (!channels) return null;

  const width = numberIn(dict, 'Width', 0);
  const height = numberIn(dict, 'Height', 0);
  if (!width || !height) return null;

  const filter = singleFilter(dict);

  if (filter === 'DCTDecode') {
    // A JPEG already. Belt and braces on colour: the PDF said RGB/grey, but
    // trust the JPEG's own header over it before re-encoding.
    const meta = await sharp(stream.contents).metadata();
    if (meta.space === 'cmyk' || (meta.channels !== 1 && meta.channels !== 3)) return null;
    return { input: sharp(stream.contents), channels };
  }

  if (filter === 'FlateDecode') {
    const parms = dict.lookup(name('DecodeParms'));
    const decodeParms =
      parms instanceof PDFDict
        ? parms
        : parms instanceof PDFArray && parms.size() === 1 && parms.lookup(0) instanceof PDFDict
          ? (parms.lookup(0) as PDFDict)
          : undefined;
    if (parms && !decodeParms) return null;

    let samples: Uint8Array = inflateSync(stream.contents);
    const predictor = numberIn(decodeParms, 'Predictor', 1);

    if (predictor >= 10) {
      if (
        numberIn(decodeParms, 'Colors', 1) !== channels ||
        numberIn(decodeParms, 'BitsPerComponent', 8) !== 8 ||
        numberIn(decodeParms, 'Columns', 1) !== width
      ) {
        return null;
      }
      samples = undoPngPredictor(samples, width, channels);
    } else if (predictor !== 1) {
      return null; // TIFF predictor: rare, and not worth the risk
    }

    if (samples.length < width * height * channels) return null;

    return {
      input: sharp(samples.subarray(0, width * height * channels), {
        raw: { width, height, channels },
      }),
      channels,
    };
  }

  return null; // JPX, CCITT, JBIG2, or a filter chain
}

export async function optimizePdfImages(
  input: Uint8Array,
  options: OptimizeOptions = {}
): Promise<OptimizeResult> {
  const { maxLongEdgePx, quality } = { ...DEFAULTS, ...options };

  const doc = await PDFDocument.load(input, { ignoreEncryption: true, updateMetadata: false });
  const masks = collectMaskRefs(doc);

  let imagesOptimized = 0;
  let imagesSkipped = 0;

  for (const [ref, object] of doc.context.enumerateIndirectObjects()) {
    if (!(object instanceof PDFRawStream)) continue;
    if (object.dict.lookup(name('Subtype')) !== name('Image')) continue;

    if (masks.has(ref.toString())) {
      imagesSkipped++;
      continue;
    }

    let decoded: Decoded | null;
    try {
      decoded = await decode(object);
    } catch {
      decoded = null; // anything unexpected: leave the image exactly as it was
    }

    if (!decoded) {
      imagesSkipped++;
      continue;
    }

    let pipeline = decoded.input.resize({
      width: maxLongEdgePx,
      height: maxLongEdgePx,
      fit: 'inside',
      withoutEnlargement: true,
    });
    if (decoded.channels === 1) pipeline = pipeline.toColourspace('b-w');

    const { data, info } = await pipeline
      .jpeg({ quality, mozjpeg: true })
      .toBuffer({ resolveWithObject: true });

    if (data.length > object.contents.length * (1 - MIN_SAVING)) {
      imagesSkipped++;
      continue;
    }

    // Same dictionary — masks, intent, interpolation all kept — with the new
    // encoding described. Assigned to the SAME ref, so every page that draws
    // this image keeps pointing at it.
    const dict = object.dict.clone(doc.context);
    dict.set(name('Filter'), name('DCTDecode'));
    dict.delete(name('DecodeParms'));
    dict.set(name('Width'), PDFNumber.of(info.width));
    dict.set(name('Height'), PDFNumber.of(info.height));
    dict.set(name('BitsPerComponent'), PDFNumber.of(8));
    dict.set(name('ColorSpace'), name(info.channels === 1 ? 'DeviceGray' : 'DeviceRGB'));

    doc.context.assign(ref, PDFRawStream.of(dict, new Uint8Array(data)));
    imagesOptimized++;
  }

  const bytes = await doc.save({ useObjectStreams: true });

  // Never hand back something bigger than what came in.
  if (bytes.length >= input.length) {
    return { bytes: input, before: input.length, after: input.length, imagesOptimized: 0, imagesSkipped };
  }

  return { bytes, before: input.length, after: bytes.length, imagesOptimized, imagesSkipped };
}
