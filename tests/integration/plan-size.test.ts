import { readFile } from 'node:fs/promises';

import sharp from 'sharp';
import { beforeAll, describe, expect, it } from 'vitest';

import { generateTreatmentPlanPdf } from '@/lib/pdf/generate';
import { DEFAULT_TEMPLATE_SETTINGS, type Location, type TreatmentPlanData } from '@/types';

/**
 * Plans have to fit in an email.
 *
 * Written on 2026-10-07 after Ericka reported plans of 5.4 MB against the 5 MB
 * attachment limit she sends them under. Two causes, one test each:
 *   - the uploaded Canva templates carried print-sized photos (now slimmed on
 *     upload by lib/pdf/optimize-images)
 *   - every extra page of treatments embedded the continuation artwork again
 *     (now copied once and shared)
 *
 * Runs against the LIVE templates on purpose: the promise is about the PDFs the
 * team actually gets, so a heavy template slipping back in should fail here.
 */

const EMAIL_LIMIT = 5 * 1024 * 1024;

/** The dentist photo exactly as the browser sends it: a 512 px circular PNG. */
let doctorPhoto: string;

beforeAll(async () => {
  const png = await sharp(await readFile('public/dentist-photos/dr-adina-low.png'))
    .resize(512, 512, { fit: 'cover' })
    .png()
    .toBuffer();
  doctorPhoto = `data:image/png;base64,${png.toString('base64')}`;
});

/** A plan with `count` treatments across several visits and phases. */
function plan(location: Location, count: number): TreatmentPlanData {
  return {
    patientName: 'Jonathan Santos-O’Brien',
    doctorName: 'Dr Adina Low',
    doctorPhoto,
    date: '2026-10-07',
    location,
    totalAmount: count * 150,
    items: Array.from({ length: count }, (_, i) => ({
      id: `i${i}`,
      phase: 1 + Math.floor(i / 10),
      visitNo: 1 + Math.floor(i / 4),
      itemCode: String(100 + i),
      times: 1,
      description: 'Tooth-coloured restoration, three surfaces, posterior tooth — direct.',
      tooth: String(11 + (i % 30)),
      fees: [{ id: `f${i}`, quantity: 1, unitFee: 150 }],
    })),
  };
}

const render = (location: Location, count: number) =>
  generateTreatmentPlanPdf({ data: plan(location, count), settings: DEFAULT_TEMPLATE_SETTINGS });

const mb = (bytes: number) => `${(bytes / 1048576).toFixed(2)} MB`;

describe('plan size', () => {
  it.each(['essendon', 'burwood', 'mulgrave'] as const)(
    'a long %s plan, with a dentist photo, fits in a 5 MB email',
    { timeout: 60_000 },
    async (location) => {
      // 30 treatments is a long plan: cover, three pages of treatments, team page.
      const bytes = await render(location, 30);
      expect(bytes.length, `${location} plan is ${mb(bytes.length)}`).toBeLessThan(EMAIL_LIMIT);
    }
  );

  it('an extra page of treatments costs text, not another copy of the artwork', { timeout: 60_000 }, async () => {
    // 20 and 30 treatments differ by exactly one continuation page. Before the
    // fix, each one re-embedded its photo — 0.25 to 0.55 MB a page.
    const [two, three] = await Promise.all([render('burwood', 20), render('burwood', 30)]);
    expect(three.length - two.length, `one more page added ${mb(three.length - two.length)}`).toBeLessThan(
      100 * 1024
    );
  });
});
