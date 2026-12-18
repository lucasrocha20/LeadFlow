# Meridian submission audit — remediation log

Every modification made after the audit ([MERIDIAN_AUDIT_REPORT.md](MERIDIAN_AUDIT_REPORT.md)), and why. Made on 2026-12-17 with the owner's approval ("fix all"). No file was changed before the findings were presented, and git history was not rewritten.

## Changes

| #   | File                                                   | Change                                                                                                                                                                  | Finding                | Why                                                                                                                                                     |
| --- | ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `.env.example`                                         | Comment example `Acme Sales <sales@acme.com>` → `<sales@acme.example>`                                                                                                  | P-1                    | `acme.com` is a real, registrable domain. Phase 5 fixed the same example in `src/config.ts` but missed this copy.                                       |
| 2   | `test/adapters.test.ts`                                | Consent evidence `pageUrl: 'https://acme.com/contact'` → `'https://acme.example/contact'`                                                                               | P-1                    | Real domain in test data                                                                                                                                |
| 3   | `test/config.test.ts`                                  | `EMAIL_FROM: 'a@b.co'` → `'sales@acme.example'`                                                                                                                         | P-1                    | `b.co` is a real domain                                                                                                                                 |
| 4   | `test/scoring-engine.test.ts`                          | `ana` → `lead-fixture-10` on `gmail.com` (input and expected facts text); `ana` → `lead-fixture-11` on `hotmail.com`                                                    | P-1                    | Short, plausible real mailboxes. The free-mail domains stay because the rules under test match on them.                                                 |
| 5   | `test/fixtures/typeform.json`, `test/adapters.test.ts` | `form_id` → `LFform01` (also the `definition.id`); response `token` → a made-up fixture value (fixture, the expected `externalId` and `responseToken`)                  | T-3                    | The earlier values were not written for this project. They're now made up for this project; the payload structure (Typeform's API format) is unchanged. |
| 6   | `docs/screenshots/terminal-capture.png`                | Re-rendered the one line with the email address: `ana.souza@acme-demo.com` → `ana.souza@acme-demo.example`                                                              | P-4                    | The address used a real, registrable domain. See [Screenshot method](#screenshot-method).                                                               |
| 7   | `docs/meridian/SECURITY_AUDIT.md`                      | Corrected the claim that "a case-insensitive scan finds no remaining real business domains" (and the matching row of its validation table) with a pointer to this audit | Documentation accuracy | This audit found a few addresses that scan had missed (items 1–4), so the claim was wrong                                                               |
| 8   | `docs/meridian/MERIDIAN_AUDIT_REPORT.md`               | New: findings, severity, affected files, status, packaging guidance, final checklist                                                                                    | Deliverable 1 and 3    | Required by the brief                                                                                                                                   |
| 9   | `docs/meridian/MERIDIAN_REMEDIATION_LOG.md`            | New: this file                                                                                                                                                          | Deliverable 2          | Required by the brief                                                                                                                                   |

Nothing in `src/` changed, and the application's behavior is unchanged. The edits only touch example text, test data, one image and documentation.

## Screenshot method

The image was patched, not retaken, so everything else stays byte-for-byte the original capture. Steps:

1. **Measured the original line:** DejaVu Sans Mono, 14 px, x = 83, baseline y = 142. Rendering the original text with those settings reproduces the line's ink bounding box exactly (x 85–804, rows 131–144). Colors: keys `#79c0ff`, text `#c9d1d9`, background `rgb(22,27,34)`.
2. **Painted over that line's band** (rows 126–148, inside the terminal window) with the uniform background, verified to be the only color in the band's margins.
3. **Rendered the corrected line** at the measured geometry, with `sharp`/SVG in a scratch directory outside the repository (no project dependency added).
4. **Verified the result:** 0 pixels changed outside the band; format unchanged (1100×972 RGB, no alpha); checked visually.

The only visible difference from a fresh capture is antialiasing: the original used subpixel rendering, the patch uses grayscale.

## Not changed, and why

| Finding                                             | Reason                                                                                                                                                                                                                                                        |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S-2: local `.env`                                   | It isn't in git, so it's handled by packaging: submit with `git archive` or a clone. Its values were not read out, and the file was not edited.                                                                                                               |
| P-2: `lead-fixture-NN@` and `x` at `mailinator.com` | Deliberate. The scoring rules being tested match on free-mail and disposable domains, and the local parts are visibly synthetic.                                                                                                                              |
| P-3: phone numbers                                  | No reserved fictional range exists for Brazilian numbers, and the tests need numbers that validate. **Owner decision.**                                                                                                                                       |
| P-5: owner name and personal email                  | The name is deliberate authorship (MIT license, `package.json`). Removing the email from commit metadata requires a history rewrite and a force-push of `main`, which wasn't explicitly approved. **Owner decision**; avoidable by submitting without `.git`. |
| E-2: ownership                                      | Only the owner can confirm that LeadFlow isn't subject to an employer's or client's rights                                                                                                                                                                    |
| T-4: brief text in `.claude/`                       | **Resolved:** the files were removed from the repository (commit `aa9af17`).                                                                                                                                                                                  |
| T-5: AI-assisted authorship                         | Disclosure is already in place; whether any rule applies depends on the program                                                                                                                                                                               |
| Git history                                         | Old example values and the previous screenshot remain in past commits (listed in the audit report). They're synthetic. Rewriting needs explicit approval.                                                                                                     |

## Validation after the changes

| Check                                                                                 | Result                                                                                                       |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `npx prisma validate`, `npm run lint`, `format:check`, `typecheck`, `build`, `doctor` | Pass                                                                                                         |
| `npm test` (unit)                                                                     | 315 passed                                                                                                   |
| `npm run test:integration`                                                            | 91 passed                                                                                                    |
| `npm run test:e2e`                                                                    | 15 passed                                                                                                    |
| Secret scan of the files being submitted                                              | 63 hits, all in the reviewed placeholder classes (S-1); no provider-format token, key or high-entropy string |
| Real-domain address scan                                                              | Only the deliberate `lead-fixture-NN@` and `x` at `mailinator.com` remain                                    |
| Typeform sample identifiers                                                           | None left in the files                                                                                       |
| Git history scan                                                                      | No secrets. The historical values above are still present (not rewritten).                                   |
