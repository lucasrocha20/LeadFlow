# Meridian submission compliance audit

- **Date:** 2026-12-17
- **Scope:** the LeadFlow repository as it will be submitted, and its git history (11 commits, baseline `28f47d6`)
- **Brief:** `.claude/AUDIT_FOR_MERIDIAN.md`
- **Changes made:** [MERIDIAN_REMEDIATION_LOG.md](MERIDIAN_REMEDIATION_LOG.md)

This report does not declare the repository compliant. Items marked **NEEDS MANUAL REVIEW** can only be settled by the owner.

## What was inspected

- **Files:** all 169 tracked files, plus untracked ones (only the audit brief).
- **Local and ignored files:** the ignored local `.env` (values classified, never printed), and the ignored generated directories (`node_modules/`, `dist/`, `src/generated/`).
- **Text content:**
  - source and configuration (TypeScript, JSON, YAML, TOML, Prisma schema);
  - the 7 SQL migrations and the seed;
  - all documentation;
  - test fixtures (`test/fixtures/`) and test data inside test files.
- **Images:** the 5 PNG screenshots (3 remain; the two Bull Board captures were later removed), inspected visually and pixel by pixel.
- **Git history:** every line added in every commit, files deleted from history, and author and committer identities.
- **Dependencies:** all 444 packages in `package-lock.json`, with their licenses.

**Methods:**

- **Secret patterns:** AWS, GCP and Azure keys; GitHub, Slack, Stripe, HubSpot, Resend, Meta, Twilio, SendGrid and npm tokens; JWTs; private keys and certificates; URLs with embedded credentials; generic `secret/token/password/key = …` assignments.
- **High-entropy strings:** a heuristic for random-looking values.
- **Personal data:** every email domain, phone number, URL host, person-like name, local path, hostname and private IP.
- **Employer markers:** confidentiality and proprietary notices, internal hostnames, ticket keys.
- **Third-party material:** attribution and provenance markers, and provider sample identifiers in fixtures.

## Findings

Severity: **High** means a confirmed secret or real personal data; **Medium** means exposure depends on how the submission is packaged; **Low** means synthetic data that could still be confused with something real; **Info** means no risk on its own.

### A. Secrets

| ID  | Finding                                                                                                                                                                                                                                                                                                                                                                                                              | Severity | Files                                                                  | Status                                                                      |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | ---------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| S-1 | No real credential in current files or git history. 63 pattern hits, each one of: code reading settings (`config.X`), README examples (`my-form-secret`, `my-admin-token-…`), test values (`e2e-form-secret`, `reply-secret`, `client-secret`, `unsub-secret`), doc placeholders (connection-string formats with a placeholder password). No provider-format token, private key, certificate or high-entropy string. | —        | —                                                                      | **Placeholder, no action**                                                  |
| S-2 | The local `.env` is untracked, ignored and was never committed. Its 7 secret values all look like placeholders, its URLs are `localhost`, and the real-provider tokens are empty. It would be included only if the working folder were uploaded as-is.                                                                                                                                                               | Medium   | `.env` (not in git)                                                    | **Mitigated by packaging:** submit a git clone or `git archive` (see below) |
| S-3 | The local development database login (user and password both `leadflow`) appears in Compose, CI, `.env.example`, tests and docs. It's documented as local-only, and Compose binds it to `127.0.0.1`.                                                                                                                                                                                                                 | Info     | `docker-compose.yml`, `.github/workflows/ci.yml`, `.env.example`, docs | **Placeholder, no action**                                                  |

### B. Personal and confidential data

| ID  | Finding                                                                                                                                                                                                                                                                                                                                                                                     | Severity | Files                                                                                         | Status                                                                                     |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| P-1 | Example addresses and URLs on real, registrable domains: `sales@acme.com`, `https://acme.com/contact`, `a` at `b.co`, `ana` at `gmail.com`, `ana` at `hotmail.com`                                                                                                                                                                                                                          | Low      | `.env.example`, `test/adapters.test.ts`, `test/config.test.ts`, `test/scoring-engine.test.ts` | **Fixed** (reserved `.example` domains, or `lead-fixture-NN@`)                             |
| P-2 | `lead-fixture-NN@` addresses on gmail, hotmail, yahoo.com.br and mailinator, plus `x` at `mailinator.com`. Deliberate: the scoring rules match on these domains (free-mail, disposable). The local parts are visibly synthetic.                                                                                                                                                             | Info     | `test/fixtures/qualification-leads.json`, `test/scoring-engine.test.ts`                       | **Accepted**                                                                               |
| P-3 | Brazilian phone numbers use placeholder patterns (São Paulo and Belo Horizonte mobiles such as `+55 11 9…`), and tests generate random numbers in the same range. Brazil has no reserved fictional range, so a number could belong to a real subscriber. The tests need numbers that validate. None is ever dialed: tests use fakes or dry-run, and the E2E harness runs in `OFFLINE_MODE`. | Low      | fixtures, tests, README, screenshot                                                           | **NEEDS MANUAL REVIEW**                                                                    |
| P-4 | The README screenshot showed `ana.souza@acme-demo.com`, on a real, registrable domain                                                                                                                                                                                                                                                                                                       | Low      | `docs/screenshots/terminal-capture.png`                                                       | **Fixed** (that line re-rendered with `acme-demo.example`)                                 |
| P-5 | The owner's name is in `LICENSE`, `package.json` and the repository URLs (`github.com/lucasrocha20/LeadFlow`). Git commit metadata includes the owner's **personal webmail address**, plus a GitHub noreply address.                                                                                                                                                                        | Info     | `LICENSE`, `package.json`, `README.md`, git history                                           | **NEEDS MANUAL REVIEW**: deliberate authorship; the email ships only if `.git` is included |
| P-6 | Person names are common, generic Brazilian placeholders (Ana Souza, Maria da Silva, João Pereira, Carla Mendes; Carla Dias and Bruno Lima in screenshots) with no real contact data. No customer records, database exports, local paths, hostnames, private IPs or internal URLs anywhere.                                                                                                  | —        | —                                                                                             | **OK**                                                                                     |

### C. Employer material

| ID  | Finding                                                                                                                                                                                                                                                                                                                                                                                              | Severity | Status                  |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | ----------------------- |
| E-1 | No sign of employer or client material: no confidentiality or proprietary notices, no company or client names, no internal hosts or ticket keys. `config/crm.json` holds only HubSpot's standard stage values, with an empty `owners` map. The only copyright notice is the owner's MIT license. The business logic (lead follow-up) is generic.                                                     | —        | **No evidence found**   |
| E-2 | Ownership can't be established from the repository alone. Most of the code was committed on a weekday (2026-09-23, 15:01–21:22, UTC−3). The docs mention a "pilot" and reviewing configuration "with sales" for an unnamed business. The machine this audit ran on has a name in an asset-tag style; it's not in any file, but if it's employer-issued equipment, an employment IP clause may apply. | —        | **NEEDS MANUAL REVIEW** |

### D. Third-party material

| ID  | Finding                                                                                                                                                                                                                                                                                                                                                                                | Severity | Status                          |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | ------------------------------- |
| T-1 | Repository license: MIT, held by the owner                                                                                                                                                                                                                                                                                                                                             | —        | **OK**                          |
| T-2 | Dependencies (444 packages): every runtime package is permissive (MIT 94, Apache-2.0 8, ISC 6, BlueOak-1.0.0 5, BSD-3-Clause 4, BSD-2-Clause 1, 0BSD 1). File-level copyleft only in dev tooling that is used unmodified and never shipped: `lightningcss` (MPL-2.0, via Vitest) and `elkjs` (EPL-2.0, via Prisma Studio). Nothing GPL, AGPL, LGPL, SSPL, BUSL, unknown or unlicensed. | Info     | **OK**                          |
| T-3 | The Typeform fixture used `form_id` and response `token` values that weren't written for this project. The rest of the payload was written for this project.                                                                                                                                                                                                                           | Low      | **Fixed** (made-up identifiers) |
| T-4 | Program brief text was kept in `.claude/` during this audit. It has since been removed from the repository (commit `aa9af17`), and no doc restates it.                                                                                                                                                                                                                                 | —        | **Resolved** (removed)          |
| T-5 | Large parts of the code and docs were written with an AI coding assistant (Claude Code), disclosed by `.claude/CLAUDE.md` and a `Co-Authored-By` trailer. That isn't third-party copyrighted material, but submission rules on AI-assisted work, if any, apply.                                                                                                                        | Info     | **NEEDS MANUAL REVIEW**         |
| T-6 | Code and docs: no attribution, "adapted from" or provenance markers. `.gitignore` starts from GitHub's Node template (CC0-1.0). The screenshots are the owner's captures of LeadFlow's own terminal output (the Bull Board UI captures were later removed). The README badges are linked from shields.io, not copied in.                                                               | —        | **OK**                          |

### Git history (inspected separately)

- **No secret** was ever committed: no provider-format tokens or keys in any added line, and `.env` was never tracked. The one file missing from the current tree, `test/db/e2e.test.ts`, was renamed to `test/e2e/e2e.test.ts`.
- **Earlier versions of the fixed items remain in history**, as removing a value from the current files doesn't remove it from past commits:

  | Value                                                           | Commits containing it   |
  | --------------------------------------------------------------- | ----------------------- |
  | Typeform sample `form_id` / `token`                             | 2                       |
  | `sales@acme.com`                                                | 2                       |
  | `ana` at `gmail.com`, `a` at `b.co`, `https://acme.com/contact` | 1 each                  |
  | Previous screenshot (shows `ana.souza@acme-demo.com`)           | blob added in `cdb5aa1` |

  All of these are synthetic examples, not real data.

- **Author identity:** commit metadata contains the owner's name and personal webmail address (P-5).
- **No rewrite performed.** Removing any of the above from history would need `git filter-repo` (or similar) and a force-push of `main`, invalidating every existing clone. That needs the owner's explicit approval. Alternatively, submit without `.git` (below), which leaves history out entirely.

## Packaging guidance for the submission

Submit from git, not from the working folder:

```bash
git archive --format=zip -o leadflow.zip HEAD     # tracked files only, no history
```

`git archive` contains only tracked files: no `.env`, `node_modules/`, `dist/`, `src/generated/` or the untracked audit brief, and no history. If the submission must include history, use a fresh `git clone`; then P-5 and the historical values above are part of it.

## Final checklist

| Requirement                                       | Result                       | Notes                                                                                                                                               |
| ------------------------------------------------- | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| No confirmed secrets in the files being submitted | **PASS**                     | S-1. Submit via git so the local `.env` stays out (S-2).                                                                                            |
| No secrets in git history                         | **PASS**                     | No credential was ever committed                                                                                                                    |
| No real personal or confidential data             | **NEEDS MANUAL REVIEW**      | Addresses and screenshot fixed (P-1, P-4); phone numbers (P-3) and the owner's email in commit metadata (P-5) need a decision                       |
| No employer-owned material                        | **NEEDS MANUAL REVIEW**      | No evidence found (E-1); only the owner can confirm (E-2)                                                                                           |
| Third-party code and assets properly licensed     | **NEEDS MANUAL REVIEW**      | Dependencies and repository license pass (T-1, T-2); fixture ids replaced (T-3); brief text removed (T-4); AI-assistance rules (T-5) need the owner |
| Test data is fictional                            | **PASS** with the P-3 caveat | Names and addresses fictional; phone numbers can't be guaranteed unassigned                                                                         |
| The application can still be installed and tested | **PASS**                     | lint, format, typecheck, build and `doctor` pass; 315 unit + 91 integration + 15 E2E tests pass after remediation                                   |
| Documentation accurately describes the project    | **PASS**                     | SECURITY_AUDIT.md corrected where this audit proved it wrong (see the remediation log)                                                              |

**Overall:** not declared compliant. No secret or real personal data was found, and the fixable low-severity items are fixed. Three items (P-3, P-5, E-2) and one informational item (T-5) depend on facts only the owner can confirm.
