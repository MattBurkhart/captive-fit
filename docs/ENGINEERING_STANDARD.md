# Engineering standard

Version 2, 27 December 2026. It replaces version 1.2 and holds only the rules in force. Every change to this repository follows it.

## 1. What this repository is

One page, the readiness page (`public/readiness.html`), and the server that serves it and emails the PDF it makes. The page is a demonstration: it works its figures out itself, in the browser, and says so on every view and on both pages of its PDF.

## 2. The page and its research

- The page is held byte for byte. Its sha256, and that of each of the six scripts that came with it (`prototype-tests/`), is recorded in `readiness.sha256` at the repository's root and checked on every run of CI, against the file and against the built site.
- A change to the page is the whole file replaced, by pull request, with its new sha256 recorded. It is not edited here. One exception: its comments may be cleaned, by pull request, under a committed proof that nothing a visitor sees and nothing that runs has changed.
- The research the page's state tables are built from (`review/research/state/`) is held the same way, by its own `MANIFEST.sha256`. A value is taken only from an official source, and "none found" is never written as 0.

## 3. Changes and review

- Every change reaches `main` by pull request, reviewed by the repository's owner. No direct push.
- Branch names say the kind of change (`app/…`, `server/…`, `records/…`, `cleanup/…`).
- Each pull request ends in a commit whose checks pass. Where the repository's host does not enforce these rules, they stand all the same.

## 4. Checks

- Every pull request runs the research check, the tests, the stand-in guard, the type check, the linter, the formatter, the build and the built-site tests. Merge only on green.
- The code is typed (TypeScript). Node is pinned to one version (`.nvmrc` and `engines`).
- Every dependency is pinned in the lockfile. A version is at least two weeks old when it is added.

## 5. Releases

- Releases are tagged. Staging deploys every merge to `main`.
- Production deploys only from a tagged commit of `main`, through a `release` branch that only the owner moves, and only by fast-forwarding it to that tag. Nothing deploys from a working branch.
- The host builds with `npm run build`. `NODE_ENV=production` is set at runtime only.
- A change to the response headers (section 7) reaches staging and is read there before it is released.

## 6. Secrets, data and privacy

- No client data is in the repository.
- Secrets live only in the host's environment, never in the repository. `.env.example` lists every variable the server reads, with its default, and never a secret's value. An invalid value refuses start-up by name; it is never quietly replaced by a default.
- The server stores nothing. What an email sends is stated: one message to the visitor with the PDF, and a copy to the site's own address.
- Logs carry no request body, no address and none of a visitor's figures.
- Before the server stores anything, this standard is extended first: schema changes as reviewed files, a backup that has been restored and checked, and a stated retention.

## 7. The server

- **One service, one origin.** The server serves the built page itself. There is no CORS.
- **The mail seam.** Outbound mail sits behind one interface in `server/adapters/`, with the mail service's adapter and a local stand-in. Every test passes on the stand-in. The stand-in never reaches staging or production: the server refuses to start with it when the environment is not local, and CI asserts it. With no adapter, a call to the seam throws by name.
- **The health check.** The host checks `GET /health`, a fast 200.
- **Response headers.** Every response the server's own code writes carries `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, and a `Content-Security-Policy` that includes `frame-ancestors 'none'`. The page's policy allows its inline script by a hash the server computes from the file it serves; no hash is typed. Scripts are never allowed by `'unsafe-inline'`, `'unsafe-eval'` or a host.

## 8. Agent sessions

- Commands are shown before they run.
- Git state changes, pushes and long runs are the owner's.
- Outputs are version-named and never overwritten.
- A session edits nothing outside its own branch.
