import { readFile } from 'node:fs/promises';

import sharp from 'sharp';
import { PDFDocument, PDFName, PDFRawStream, type PDFImage, type PDFRef } from 'pdf-lib';
import { describe, expect, it } from 'vitest';

import { optimizePdfImages } from '@/lib/pdf/optimize-images';
import { validateTemplatePdf } from '@/lib/pdf/validate-template';

/**
 * The photo shrinker that keeps generated plans under the 5 MB email limit.
 *
 * Written on 2026-10-07 after Ericka's plans came out at 5.4 MB. Run on her real
 * Canva exports first, because those are what it exists for; then on small
 * synthetic files for the cases that must NOT change — transparency, CMYK — since
 * a patient-facing document with the wrong colours is worse than a big one.
 */

const load = (path: string) => readFile(path).then((b) => new Uint8Array(b));

/** Every image XObject in a saved PDF, by ref. */
async function imagesIn(bytes: Uint8Array) {
  const doc = await PDFDocument.load(bytes);
  const images: { ref: PDFRef; stream: PDFRawStream }[] = [];
  for (const [ref, object] of doc.context.enumerateIndirectObjects()) {
    if (object instanceof PDFRawStream && object.dict.lookup(PDFName.of('Subtype')) === PDFName.of('Image')) {
      images.push({ ref, stream: object });
    }
  }
  return images;
}

const filterOf = (stream: PDFRawStream) => stream.dict.lookup(PDFName.of('Filter'))?.toString();
const sizeOf = (stream: PDFRawStream, key: 'Width' | 'Height') =>
  Number(stream.dict.lookup(PDFName.of(key))?.toString());

/** A noisy photo-like picture — noise, so it is not trivially compressible. */
function photo(width: number, height: number, channels: 3 | 4) {
  return sharp({
    create: { width, height, channels, background: { r: 43, g: 191, b: 179, alpha: 0.6 }, noise: { type: 'gaussian', mean: 128, sigma: 30 } },
  });
}

/** One page carrying one image, drawn full width. */
async function pdfWith(embed: (doc: PDFDocument) => Promise<PDFImage>) {
  const doc = await PDFDocument.create();
  const image = await embed(doc);
  const page = doc.addPage([810, 1440]);
  page.drawImage(image, { x: 0, y: 0, width: 810, height: 810 * (image.height / image.width) });
  return doc.save();
}

describe('optimizePdfImages — the real Canva exports', () => {
  it.each([
    ['TreatmentPlanBlank.pdf', 'plan'],
    ['burwood-team.pdf', 'team'],
    ['burwood-mulgrave-team.pdf', 'team'],
    ['essendon-team.pdf', 'team'],
    ['mulgrave-team.pdf', 'team'],
  ] as const)('shrinks %s and leaves it a valid template', async (file, kind) => {
    const input = await load(`public/templates/originals/${file}`);
    const result = await optimizePdfImages(input);

    expect(result.before).toBe(input.length);
    expect(result.after).toBe(result.bytes.length);
    // Every one of these is at least halved in practice; a third is the floor
    // that would still mean the optimizer is doing its job.
    expect(result.after, `${file} only went from ${result.before} to ${result.after}`).toBeLessThan(
      result.before * 0.67
    );

    // Same pages at the same size — the layout coordinates depend on it.
    const [before, after] = await Promise.all([PDFDocument.load(input), PDFDocument.load(result.bytes)]);
    expect(after.getPageCount()).toBe(before.getPageCount());
    after.getPages().forEach((page, i) => {
      expect(page.getSize()).toEqual(before.getPage(i).getSize());
    });

    // And it still passes the exact check an upload has to pass.
    expect(await validateTemplatePdf(result.bytes, kind)).toMatchObject({ ok: true });
  });
});

describe('optimizePdfImages — what it changes', () => {
  it('turns a big lossless photo into a JPEG no wider than 1700 px, same shape, same colour', async () => {
    // The actual culprit: Canva had stored an 1800x1800 photo losslessly.
    const png = await photo(2400, 1200, 3).png().toBuffer();
    const input = await pdfWith((doc) => doc.embedPng(png));
    expect(filterOf((await imagesIn(input))[0].stream)).toBe('/FlateDecode');

    const result = await optimizePdfImages(input);
    expect(result.imagesOptimized).toBe(1);
    expect(result.after).toBeLessThan(result.before / 2);

    const [{ stream }] = await imagesIn(result.bytes);
    expect(filterOf(stream)).toBe('/DCTDecode');
    expect(sizeOf(stream, 'Width')).toBe(1700);
    expect(sizeOf(stream, 'Height')).toBe(850);

    // The JPEG's own header has to agree with what the PDF dictionary claims,
    // or viewers draw garbage.
    const meta = await sharp(stream.contents).metadata();
    expect([meta.width, meta.height, meta.channels]).toEqual([1700, 850, 3]);

    // Same average colour: a channel swap or a wrong predictor would move it a lot.
    const [was, now] = await Promise.all([sharp(png).stats(), sharp(stream.contents).stats()]);
    now.channels.slice(0, 3).forEach((channel, i) => {
      expect(Math.abs(channel.mean - was.channels[i].mean)).toBeLessThan(3);
    });
  });

  it('keeps transparency exactly as it was, and only changes the photo under it', async () => {
    const png = await photo(2000, 2000, 4).png().toBuffer();
    const input = await pdfWith((doc) => doc.embedPng(png));

    const before = await imagesIn(input);
    const mask = before.find(({ stream }) => stream.dict.has(PDFName.of('SMask')) === false)!;

    const result = await optimizePdfImages(input);
    const after = await imagesIn(result.bytes);

    // The photo became a JPEG and still points at a soft mask...
    const picture = after.find(({ stream }) => stream.dict.has(PDFName.of('SMask')))!;
    expect(filterOf(picture.stream)).toBe('/DCTDecode');

    // ...and the mask itself is byte-for-byte untouched.
    const maskAfter = after.find(({ ref }) => ref.toString() === mask.ref.toString())!;
    expect(filterOf(maskAfter.stream)).toBe('/FlateDecode');
    expect(Buffer.from(maskAfter.stream.contents).equals(Buffer.from(mask.stream.contents))).toBe(true);
  });
});

describe('optimizePdfImages — what it must leave alone', () => {
  it('does not touch a CMYK photo', async () => {
    const cmyk = await photo(2000, 2000, 3).toColourspace('cmyk').jpeg({ quality: 95 }).toBuffer();
    const input = await pdfWith((doc) => doc.embedJpg(cmyk));

    const result = await optimizePdfImages(input);
    expect(result.imagesOptimized).toBe(0);

    const [{ stream }] = await imagesIn(result.bytes);
    expect(Buffer.from(stream.contents).equals(cmyk)).toBe(true);
  });

  it('leaves a photo that is already small and compressed as it is', async () => {
    const jpeg = await photo(600, 400, 3).jpeg({ quality: 70, mozjpeg: true }).toBuffer();
    const input = await pdfWith((doc) => doc.embedJpg(jpeg));

    const result = await optimizePdfImages(input);
    expect(result.imagesOptimized).toBe(0);
    expect(result.after).toBeLessThanOrEqual(result.before);
  });

  it('never hands back a bigger file', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([810, 1440]).drawText('No pictures here');
    const input = await doc.save();

    const result = await optimizePdfImages(input);
    expect(result.after).toBeLessThanOrEqual(result.before);
    expect(result.bytes.length).toBe(result.after);
  });
});
