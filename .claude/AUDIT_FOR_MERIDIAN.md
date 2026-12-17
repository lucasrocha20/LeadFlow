# LeadFlow — Meridian Submission Compliance Audit

Act as a senior software engineer performing a thorough compliance and security audit of this repository before it is uploaded to the Meridian Realistic Coding Sessions evaluation environment.

## Objective

Inspect the entire repository and identify anything that could violate the following submission requirements:

1. No secrets or credentials.
2. No real personal or confidential data.
3. No employer-owned or employer-confidential material.
4. No third-party material without appropriate permission or licensing.

Do not modify files before completing the initial audit.

## Phase 1 — Repository Inspection

Inspect:

- All tracked and untracked files.
- Source code and configuration files.
- Environment files (`.env`, `.env.*`).
- JSON, YAML, TOML and other configuration files.
- SQL scripts, migrations and database seeds.
- Documentation and README files.
- Test fixtures, snapshots and sample datasets.
- Git history and committed files.
- Dependencies and their licenses.
- Uploaded assets and generated files.

## Phase 2 — Identify Risks

### A. Secrets

Look for:

- API keys and access tokens.
- Passwords and connection strings.
- Private keys and certificates.
- Cloud credentials.
- Webhook secrets.
- Hardcoded authentication credentials.

Distinguish real credentials from clearly documented placeholders.

### B. Personal and Confidential Data

Look for:

- Real names, email addresses and phone numbers.
- Customer or employee information.
- Real business records.
- Production database exports.
- Private URLs and internal infrastructure details.

### C. Employer Material

Check whether any files contain:

- Proprietary code from an employer or client.
- Internal documentation.
- Company-specific business logic.
- Confidential architecture or infrastructure details.
- Material copied from work repositories.

Do not assume ownership based only on the repository being publicly accessible.

### D. Third-Party Material

Identify:

- Code copied from external repositories.
- Assets, templates and documentation from third parties.
- Dependencies with restrictive or incompatible licenses.
- Files without clear ownership or licensing information.

Check the repository license and dependency licenses.

## Phase 3 — Remediation

After presenting the findings, fix confirmed issues:

- Remove actual secrets and replace them with environment variable references.
- Add safe `.env.example` files containing placeholders only.
- Replace real personal data with clearly fictional test fixtures.
- Remove employer-owned or confidential material.
- Remove unauthorized third-party code and assets.
- Preserve legitimate application functionality.
- Update documentation and setup instructions.
- Ensure no production credentials or customer accounts are required.

Do not merely rename files, obfuscate strings, or modify patterns to bypass automated scanners.

Do not delete or rewrite Git history without first explaining the implications and obtaining approval.

If ownership or licensing cannot be established, flag the material for manual review instead of assuming it is safe.

## Phase 4 — Final Validation

Run appropriate repository checks and scans.

Verify:

- No confirmed secrets remain in the files being submitted.
- No real personal or confidential data remains.
- No employer-owned material is included.
- Third-party code and assets have appropriate permissions.
- Test data is fictional.
- The application can still be installed and tested.
- Documentation accurately describes the project.

Inspect Git history separately because removing a secret from the current version does not remove it from previous commits.

## Expected Deliverables

Create:

1. `MERIDIAN_AUDIT_REPORT.md` — findings, severity, affected files and remediation status.
2. `MERIDIAN_REMEDIATION_LOG.md` — every modification made and why.
3. A final checklist showing PASS, FAIL or NEEDS MANUAL REVIEW for each requirement.

Never claim the repository is compliant if any issue remains unresolved.

Start with the audit. Wait for my approval before making modifications.