# Captive Fit

Captive Fit is a readiness check for a business weighing a captive insurance company: a few figures go in, and an answer, the reasons for it and a two-page PDF report come out.

**Live: https://captivefit.realtech.one**

![ci](https://github.com/MattBurkhart/captive-fit/actions/workflows/ci.yml/badge.svg)

![Captive Fit with example figures entered: the figures, what the home state changes, the answer with its five checks, and where every premium dollar goes](readme/tool.png)

The page with example figures entered.

## The video

[![The walkthrough video: building Captive Fit](https://i.ytimg.com/vi/OrYH4q5kWXE/maxresdefault.jpg)](https://www.youtube.com/watch?v=OrYH4q5kWXE)

An 11-minute walkthrough: how the tool was engineered, then one example from start to finish.

## What it is, and who it is for

Captive Fit is for an operator who buys general liability, workers' compensation and property coverage from a carrier, and who wants to know whether a captive is worth a serious look.

It puts two kinds of source in one place. The first is state insurance law: each state's premium tax, read from the state's own statute or regulator, and what four states do about workers' compensation through a state fund. The second is the terms of a legal service, which the page calls outside general counsel: what it does for a captive, and what it costs.

It was built for a law firm, in two regulated fields, insurance and legal services.

As of the release of 27 December 2026, the live site serves the page in this repository.

## How it is used

Captive Fit is production software: live since November 2026, released by tag through a staging environment, and tested on every change. It was presented at a captive insurance conference and has been used in executive meetings.

A law firm includes it in its conference outreach for its outside general counsel service, and keeps it on hand for clients who are at the first stage of thinking about a captive. An owner enters a few figures from their own history: what a carrier charges them now, what a typical year of claims pays out and, if they like, what they spend on risk management. The tool answers with illustrative scenarios of how ready they are for a captive: a first financial picture, and a sense of what their own loss history could mean once they insure their own risks.

It puts counsel first. The report's next steps are to meet outside general counsel, then to connect with a broker who analyzes three years of loss runs, then to commission a feasibility study.

## What a user does, and what they get

A user sets a few figures by dragging: what a carrier charges now for all three lines, what a typical year pays out on each line, the capital they can set aside and, if they wish, their risk management spending. They choose a home state. A name and a company are optional.

The page answers as the figures move. It shows:

- an answer in a sentence, and the five checks behind it: Counsel, Size, Claims, Room for claims and Capital;
- where every premium dollar goes, with a carrier today and in a captive;
- what the home state changes, with the source its premium tax was read from;
- five years in the captive, where each year can be set to a typical year or a bad one;
- the capital to set aside, and twelve states where the captive could be licensed, side by side.

"Get the PDF" lays the same answer out as a two-page report. The user can print it, save it, or enter an address and have it emailed. The server makes an emailed report from the page itself, with the user's own figures, and sends it as a PDF attached to a plain-text message.

"Save scenario" keeps a scenario in the user's own browser. It is sent nowhere, and the server stores nothing.

![The first page of the PDF report for the same example figures: the figures, the answer with its five checks, and where every premium dollar goes](readme/report.png)

The first page of the report, for the same example figures.

## How it is built

**The page.** `public/readiness.html` is one HTML file. It works every figure out itself, in the browser. It is held byte for byte: its sha256 is recorded in `readiness.sha256`, and the tests check both the file and the built site against it.

**The server.** `server/` is Node's own HTTP server, in TypeScript that Node runs directly. It has one runtime dependency, the library that drives a headless browser. It serves the page, a health check at `GET /health` and one route, `POST /send-pdf`.

**The report is printed from the page.** For each send, a headless browser opens the site's own page, hands it the checked figures and prints it with the page's print stylesheet: letter size, exactly two pages. Anything else is refused by name. That browser may reach the server's own origin and the two hosts the page loads its typefaces from, and nothing else (`server/pdf_maker.ts`).

**Everything that arrives is checked.** A request to the send route is checked field by field against the page's own bounds. What fails is refused by name, and nothing is defaulted (`server/send_validate.ts`).

**The mail.** Each send is one plain-text message with the PDF attached, sent through the mail service's HTTP API with no package of the vendor's. The key goes into one request header and nowhere else (`server/adapters/mail.resend.ts`). The message's text is fixed in the code, and nothing in it comes from a request (`server/mail_text.ts`). A copy of each message goes to the site's own address, and the page says so beside the Send button.

**The send limits.** There are three, and none can be switched off: per network address in an hour, per recipient in a day, and in all in a day. The defaults are 5, 3 and 40. A network address and a recipient are held only as salted hashes, in memory (`server/send_limits.ts`).

**The response headers.** Every response the server's own code writes carries `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff` and one `Content-Security-Policy`. The page's policy allows the page's inline script by a hash the server computes from the bytes it serves. No hash is typed, so a replaced page needs no change to the server (`server/response_headers.ts`).

**Stopping.** On a stop signal the server takes no new sends. A send in flight finishes or is refused by name: it is never half-sent and never sent twice (`server/shutdown.ts`).

**The environments.** Staging and production are named in the code. The local mail stand-in is refused in both, and a step in CI proves the refusal (`server/adapters/index.ts`, `scripts/guard_check.ts`). A proof route for the PDF exists on staging only, and production refuses to start with it switched on (`server/config.ts`).

**The settings.** Every setting comes from the environment. A bad value refuses the start by name and is never quietly replaced by a default. `.env.example` lists every variable. One is a secret, the mail service's key, and it is listed by name only.

**What is kept.** The server stores nothing. It logs one line for each send: the outcome's name and two timings, and never an address, a name or a figure (`server/send_pdf.ts`).

## How it is tested

There are two suites.

- `npx vitest run`: 14 files, 214 tests, in Node. They cover the server piece by piece: each check and each refusal of the send route, the limits, the mail adapter, the headers, the shutdown, and the settings.
- `npm run test:site`: 5 files, 51 tests, against the built site in a real headless browser. Three of the 51 run on Linux only; they are skipped on a Mac and must run in CI.

The second suite does what the first cannot. It runs the page under its own policy, makes real PDFs and reads their text back, presses the page's own Send button, and stops the real server process with real signals.

Some tests tie the page to the server, so that a replaced page cannot drift from it: the sender and the route, the two typefaces, the two check-mark characters, and the shape of a time zone's name (`tests/readiness.mail.test.ts`, `tests/readiness.zone.test.ts`).

Six scripts that came with the page run against the built site on every run (`prototype-tests/`).

CI runs all of it on every pull request and every push to `main`: the research check, both suites, the stand-in guard, the type check, the linter, the formatter and the build. It reads no secret (`.github/workflows/ci.yml`).

## How it is released and run

- Every change reaches `main` by a reviewed pull request whose checks pass.
- Staging deploys every merge to `main`.
- Production deploys only from a tagged commit of `main`, through a `release` branch that is only ever fast-forwarded to that tag.
- A change to the response headers is read on staging before it is released.
- The host builds with `npm run build` and starts the server with `npm start`. `railpack.json` names the system libraries and fonts the headless browser needs there.
- The host checks `GET /health`, a fast 200. It reports the environment, the mail adapter, the Node version and whether the send route is on.

The rules are in `docs/ENGINEERING_STANDARD.md`.

## The state research, and how it is checked

`review/research/state/` holds the research the page's state table is built from.

- **What it is.** Each state's premium tax on an admitted property and casualty policy, and four rows on workers' compensation through a state fund. Of 51 premium tax rows, the 50 states and the District of Columbia, 50 are read. Arkansas is not: only copies of its code were found, so no value was taken.
- **The method.** A value is taken only from an official source: the legislature's own statute pages, or the state's regulator or revenue department. Copies and compilations are leads only. "None found" is never written as 0. Each row says what was not read.
- **The check.** Every row was opened again at its recorded address on 12 November 2026 and found as recorded (`State_Research_Register_v4.md`, `state_research_check_v4.json`).
- **How it reaches the page.** `build_state_data.py` builds two small tables from the rows, in `state_data.js`. A test requires each of those two lines to be in the page, whole and exactly once (`tests/readiness.state_research.test.ts`). CI checks every file of the folder against its sha256 in `MANIFEST.sha256` (`scripts/research_verify.ts`).
- **What is still open.** Arkansas's rate, Colorado's general rate in the code, Tennessee's and North Dakota's sections as they stand today, and one section of Wyoming's workers' compensation law. The register lists them.

## What is illustrative, and why

The figures on the page and in the report are illustrative. The page says so at its foot, on both pages of the PDF, and in the email. Its own sentence:

> Illustrative figures: an estimate from your answers and a reference chain scaled to your premium, not an engine run for your business. It is not advice, and a feasibility study comes before any captive is formed.

This is by design. The page asks for a handful of figures and scales a reference case to them. That is enough to show whether a captive is worth a conversation. A real answer takes the business's own loss runs, a broker's review and an actuary's feasibility study, and the report's next steps say so.

The state law is not illustrative. It is read from official sources and checked, as the section above describes.

## What is not in this repository

This is a public copy of a private repository. A script makes it from a tagged release: it copies the files of that release that are listed for publication, byte for byte, and adds this README and its two pictures.

What stays private:

- the history: this repository begins with one commit;
- the build notes, the screenshots and the papers of the build;
- the pricing work behind the reference figures;
- the research behind two other tables in the page: each state's tax on insurance bought directly from a captive, and the twelve states where a captive could be licensed;
- every setting of the deployment, and every secret. `.env.example` lists the variables by name.

## Run it locally

Node 22.22.2 exactly: `npm ci` refuses any other version.

```sh
node -p process.version   # v22.22.2
npm ci
npm run build             # the page into dist/web, the server's type check, and the headless browser under node_modules
npm run dev               # the page and its send route at http://127.0.0.1:8787
```

With `npm run dev`, the Send button makes the real PDF and writes the message to `.local/mailbox.jsonl`. Nothing is sent.

The checks, in the order CI runs them:

```sh
npm run research:verify
npx vitest run
NODE_ENV=production npm run guard:check
npm run typecheck
npm run lint
npm run format:check
npm run build
npm run test:site
```

The built-site tests need the network: the page loads its typefaces from Google Fonts.

`npm ci` reports two advisories. Both are in the test runner's packages, which are development dependencies, and `npm audit --omit=dev` reports none.

## Rights

This code is published to be read. All rights are reserved. No license is granted to copy, change or reuse it.
