// Response headers: the built site in a real browser, under the headers the
// server sends. The real server is started on dist/web with the mail stand-in, as in send_pdf.site.test.ts,
// and the project-installed headless Chromium shell opens it.
//   - The page is used as a visitor uses it (figures, the tabs, a state, a scenario saved and opened, the PDF
//     view, Send against the mail stand-in) with no securitypolicyviolation event and no policy message on the
//     console; both typefaces load; the browser sees exactly one Content-Security-Policy on the page; and no
//     request to another host carries a Referer that names the site.
//   - Negative controls, each seen to fail, and each beside a control showing that this file can see the same
//     thing succeed: an inline script added to the page (by its DOM, and in its markup) does not run; an image
//     and a fetch to another origin are refused; the page, and an API answer, are not shown in a frame on
//     another origin; a navigation from the page to another origin carries no Referer.
// "Another origin" is two small servers on this machine, on ports of their own. They send no policy at all.
// Run `npm run build` first. A run needs the network (Google Fonts).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Browser, BrowserContext, Frame, Page } from "playwright-core";
import { startServer, WEB_DIR, type RunningApp } from "../server/index.ts";
import { PAGE_TYPEFACES } from "../server/pdf_maker.ts";
import { PAGE_FILE } from "../server/static.ts";

process.env.PLAYWRIGHT_BROWSERS_PATH ??= "0";

const BUILT_PAGE = path.join(WEB_DIR, PAGE_FILE);
/** What the markup control adds to the page: one more inline script, which sets a flag if it runs. */
const ADDED_SCRIPT = "<script>window.__markup = 1;</script>";
/** A 1 by 1 PNG, for the other origin to serve. */
const PIXEL = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

let app: RunningApp;
let browser: Browser;
let dataDir: string;

/** One request heard by the other origin. */
interface Heard {
  at: "A" | "B";
  path: string;
  referer: string | undefined;
}
const heard: Heard[] = [];
const elsewhere: { A: string; B: string } = { A: "", B: "" };
const others: http.Server[] = [];

const html = (res: http.ServerResponse, body: string): void => {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(
    `<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><title>elsewhere</title></head><body>${body}</body></html>\n`,
  );
};

/** The other origin: it records what it hears and sends no Content-Security-Policy and no Referrer-Policy. */
function otherOrigin(at: "A" | "B"): http.Server {
  return http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    heard.push({ at, path: url.pathname + url.search, referer: req.headers.referer });
    if (url.pathname === "/pixel.png") {
      res.writeHead(200, { "content-type": "image/png", "access-control-allow-origin": "*" });
      return void res.end(PIXEL);
    }
    if (url.pathname === "/data") {
      res.writeHead(200, { "content-type": "text/plain", "access-control-allow-origin": "*" });
      return void res.end("elsewhere");
    }
    if (url.pathname === "/frame")
      return html(
        res,
        `<iframe id="f" src="${url.searchParams.get("of") ?? ""}" width="900" height="600"></iframe>`,
      );
    if (url.pathname === "/from")
      return html(res, `<a id="go" href="${url.searchParams.get("to") ?? ""}">go</a>`);
    if (url.pathname === "/plain") return html(res, `<p id="framed">a page that may be framed</p>`);
    if (url.pathname === "/copy") {
      // The built page with one more inline script, served with no policy: the control for the markup test.
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return void res.end(readFileSync(BUILT_PAGE, "utf8").replace("</body>", `${ADDED_SCRIPT}</body>`));
    }
    return html(res, `<p id="landed">landed</p>`);
  });
}

beforeAll(async () => {
  if (!existsSync(BUILT_PAGE)) throw new Error(`${BUILT_PAGE} is missing: run npm run build first`);
  dataDir = mkdtempSync(path.join(tmpdir(), "captive-fit-headers-site-"));
  for (const at of ["A", "B"] as const) {
    const server = otherOrigin(at);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    others.push(server);
    elsewhere[at] = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }
  app = await startServer({
    port: 0,
    env: {
      NODE_ENV: "test",
      ADAPTERS: "local",
      DATA_DIR: dataDir,
      SEND_PDF: "on",
      // Off, as on the host: CI's machine cannot start Chromium's sandbox either.
      PDF_BROWSER_SANDBOX: "off",
    },
    sendLog: () => undefined,
  });
  const { chromium } = await import("playwright-core");
  browser = await chromium.launch({ headless: true });
});

afterAll(async () => {
  await browser?.close();
  await app?.close();
  for (const server of others) await new Promise<void>((r) => server.close(() => r()));
});

/** One violation as the page's own document heard it. */
interface Violation {
  effective: string;
  blocked: string;
}
interface Watched {
  __violations?: Violation[];
  __added?: number;
  __markup?: number;
  captiveFit?: { open?: unknown };
}

interface Opened {
  context: BrowserContext;
  page: Page;
  /** Console messages that speak of a policy or a refusal. */
  policyMessages: string[];
  errors: string[];
  violations(): Promise<Violation[]>;
  close(): Promise<void>;
}

const isPolicyMessage = (text: string): boolean => /content security policy|refused to /i.test(text);

/** A fresh context whose every document records its securitypolicyviolation events from its first moment. */
async function watchedContext(): Promise<{
  context: BrowserContext;
  watch(page: Page): Omit<Opened, "context" | "close">;
}> {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  await context.addInitScript(() => {
    const w = window as unknown as { __violations?: Array<{ effective: string; blocked: string }> };
    w.__violations = [];
    document.addEventListener("securitypolicyviolation", (e) => {
      w.__violations!.push({ effective: e.effectiveDirective, blocked: e.blockedURI });
    });
  });
  return {
    context,
    watch(page) {
      const policyMessages: string[] = [];
      const errors: string[] = [];
      page.on("console", (m) => {
        if (isPolicyMessage(m.text())) policyMessages.push(m.text());
      });
      page.on("pageerror", (e) => errors.push(String(e)));
      return {
        page,
        policyMessages,
        errors,
        violations: () =>
          page.evaluate(() => (window as unknown as Watched).__violations ?? null) as Promise<Violation[]>,
      };
    },
  };
}

/** The site's page, open and ready: its own script has run (window.captiveFit.open is there). */
async function openSite(): Promise<Opened> {
  const { context, watch } = await watchedContext();
  const page = await context.newPage();
  const watched = watch(page);
  await page.goto(`${app.url}/`);
  await page.waitForFunction(() => typeof (window as unknown as Watched).captiveFit?.open === "function");
  return { context, ...watched, close: () => context.close() };
}

const mailboxLines = (): number => {
  const file = path.join(dataDir, "mailbox.jsonl");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).length : 0;
};

describe("the page under its policy, used as a visitor uses it", () => {
  it("figures, the tabs, a state, save and open, the PDF view and Send: no violation, no policy message, both typefaces", async () => {
    const { context, watch } = await watchedContext();
    try {
      const page = await context.newPage();
      const { policyMessages, errors, violations } = watch(page);
      /** Every host the page asked for anything, and the Referer each request to another host carried. */
      const hosts = new Set<string>();
      /** One entry per request to another host: its Referer as it went on the wire, or null when it had none. */
      const asked: Array<Promise<string | null>> = [];
      const own = new URL(app.url).host;
      page.on("request", (request) => {
        const url = new URL(request.url());
        if (url.protocol !== "http:" && url.protocol !== "https:") return;
        hosts.add(url.host);
        if (url.host !== own)
          asked.push(
            request
              .allHeaders()
              .then((sent) => (sent["referer"] === undefined ? null : `${url.host}: ${sent["referer"]}`)),
          );
      });

      const response = await page.goto(`${app.url}/`);
      expect(response?.status()).toBe(200);
      // What the browser itself received: one policy, the page's, and the two other headers.
      const lines = (await response!.headersArray()).map((h) => ({
        name: h.name.toLowerCase(),
        value: h.value,
      }));
      const policies = lines.filter((h) => h.name === "content-security-policy").map((h) => h.value);
      expect(policies, "exactly one Content-Security-Policy reaches the browser").toEqual([app.page!.policy]);
      expect(lines.filter((h) => h.name === "referrer-policy").map((h) => h.value)).toEqual(["no-referrer"]);
      expect(lines.filter((h) => h.name === "x-content-type-options").map((h) => h.value)).toEqual([
        "nosniff",
      ]);

      await page.waitForSelector("#in-prem", { state: "attached" });
      await page.waitForTimeout(3300);
      expect(await violations(), "the page's document is being watched").toEqual([]);

      const set = (id: string, v: number): Promise<void> =>
        page.$eval(
          `#${id}`,
          (el, value) => {
            (el as HTMLInputElement).value = String(value);
            el.dispatchEvent(new Event("input", { bubbles: true }));
          },
          v,
        );
      // Figures and a state: the positions the prototype scripts use ($1M of premium, $2.5M of capital, Texas).
      await page.fill("#in-name", "Jordan Lee");
      await page.fill("#in-company", "Lone Star Fuel");
      await page.selectOption("#in-home", "TX");
      await set("in-prem", 10);
      await set("in-cap", 11);
      await set("in-up", 4);
      await set("in-paid-GL", 9);
      await set("in-paid-WC", 8);
      await set("in-paid-Property", 10);
      await page.waitForTimeout(1300);
      expect(await page.textContent("#v-prem")).toBe("$1M");
      expect((await page.textContent("#answer"))?.trim()).not.toBe("");

      // The tabs: each is pressed, and its panel is looked at.
      const tab = async (view: string): Promise<boolean> => {
        await page.evaluate(
          (v) => document.querySelector<HTMLElement>(`.tab[data-view="${v}"]`)!.click(),
          view,
        );
        await page.waitForTimeout(600);
        return page.evaluate((v) => !document.getElementById(`view-${v}`)!.hidden, view);
      };
      const views = await page.$$eval(".tab[data-view]", (tabs) =>
        tabs.map((t) => t.getAttribute("data-view") ?? ""),
      );
      const shown: Record<string, boolean> = {};
      for (const view of views) shown[view] = await tab(view);
      console.info(`the tabs, and whether each one's panel showed: ${JSON.stringify(shown)}`);
      for (const view of ["readiness", "capital", "saved"]) expect(shown[view], `the ${view} tab`).toBe(true);

      // A scenario saved, the figures cleared, the scenario opened again.
      expect(await tab("readiness")).toBe(true);
      await page.click("#save-btn");
      await page.waitForTimeout(400);
      expect(await page.textContent("#save-said")).toBe("Saved on this device");
      await page.click("#in-clear");
      await page.waitForTimeout(700);
      expect(await page.textContent("#v-prem")).toBe("not entered");
      expect(await tab("saved")).toBe(true);
      expect(await page.$$eval(".savedrow", (rows) => rows.length)).toBe(1);
      await page.click(".savedrow:nth-child(1) [data-open]");
      await page.waitForTimeout(1600);
      expect(await page.evaluate(() => !document.getElementById("view-readiness")!.hidden)).toBe(true);
      expect(await page.textContent("#v-prem")).toBe("$1M");

      // The PDF view, and Send through the real route to the mail stand-in.
      const before = mailboxLines();
      await page.click("#pdf-btn");
      await page.waitForTimeout(700);
      expect(await page.$$eval(".sheet", (sheets) => sheets.length), "the two PDF sheets").toBe(2);
      await page.fill("#mail-to", "visitor@example.com");
      await page.click("#mail-send");
      await page.waitForFunction(
        () => (document.querySelector("#mail-said")?.textContent ?? "") !== "Sending…",
        undefined,
        { timeout: 30_000 },
      );
      expect(await page.textContent("#mail-said")).toBe(
        "Sent. Look for it from reports@captivefit.realtech.one.",
      );
      expect(mailboxLines(), "one message in the stand-in's mailbox").toBe(before + 1);

      // Both typefaces loaded, read as the PDF maker reads them.
      const loaded = await page.evaluate(async () => {
        await document.fonts.ready;
        const families = new Set<string>();
        document.fonts.forEach((face) => {
          if (face.status === "loaded") families.add(face.family.replace(/^["']|["']$/g, ""));
        });
        return [...families].sort();
      });
      for (const family of PAGE_TYPEFACES) expect(loaded, family).toContain(family);

      const seen = await violations();
      const sentToOthers = await Promise.all(asked);
      const referers = sentToOthers.filter((r): r is string => r !== null);
      console.info(
        `used under the policy: violations ${JSON.stringify(seen)} | policy messages ${JSON.stringify(policyMessages)} | ` +
          `script errors ${JSON.stringify(errors)} | typefaces loaded ${JSON.stringify(loaded)} | hosts asked ${JSON.stringify([...hosts].sort())} | ` +
          `requests to another host ${sentToOthers.length}, of which with a Referer ${JSON.stringify(referers)}`,
      );
      expect(seen, "securitypolicyviolation events").toEqual([]);
      expect(policyMessages, "policy messages on the console").toEqual([]);
      expect(errors, "script errors").toEqual([]);
      // The page asked its own origin and the two font hosts, and nothing else; and no request to another host
      // says where the visitor is. (A typeface file is asked for by Google's stylesheet, not by the page, and may
      // carry that stylesheet's own address: every Referer seen is printed above.)
      expect([...hosts].sort()).toEqual([own, "fonts.googleapis.com", "fonts.gstatic.com"].sort());
      expect(
        referers.filter((r) => r.includes(own) || r.includes("127.0.0.1")),
        "Referers that name the site",
      ).toEqual([]);
    } finally {
      await context.close();
    }
  });
});

describe("negative controls: each is seen to fail under the policy", () => {
  it("an inline script added by the page's DOM does not run, and the violation names the script directive", async () => {
    const site = await openSite();
    try {
      const ran = await site.page.evaluate(() => {
        const script = document.createElement("script");
        script.textContent = "window.__added = 1;";
        document.head.appendChild(script);
        return (window as unknown as Watched).__added ?? null;
      });
      const seen = await site.violations();
      console.info(
        `a script added by the DOM: ran ${JSON.stringify(ran)} | violations ${JSON.stringify(seen)} | console ${JSON.stringify(site.policyMessages)}`,
      );
      expect(ran, "the added script did not run").toBeNull();
      expect(seen.length).toBe(1);
      expect(seen[0]!.effective).toMatch(/^script-src/);
      expect(seen[0]!.blocked).toBe("inline");
      expect(site.policyMessages.join("\n")).toContain("script-src");
    } finally {
      await site.close();
    }
  });

  it("an inline script added to the page's markup does not run; the same markup with no policy does (the control)", async () => {
    // The control first: the other origin serves the built page with the added script and no policy. It runs.
    const control = await watchedContext();
    try {
      const page = await control.context.newPage();
      await page.goto(`${elsewhere.A}/copy`);
      await page.waitForFunction(() => typeof (window as unknown as Watched).captiveFit?.open === "function");
      expect(
        await page.evaluate(() => (window as unknown as Watched).__markup ?? null),
        "with no policy it runs",
      ).toBe(1);
    } finally {
      await control.context.close();
    }

    // The site's own answer, headers and all, with the same script added to its body on the way to the browser.
    const { context, watch } = await watchedContext();
    try {
      const page = await context.newPage();
      const site = watch(page);
      await page.route(`${app.url}/`, async (route) => {
        const response = await route.fetch();
        // Every header as the site sent it, but for the length, which the added script changes.
        const headers = { ...response.headers() };
        delete headers["content-length"];
        await route.fulfill({
          status: response.status(),
          headers,
          body: (await response.text()).replace("</body>", `${ADDED_SCRIPT}</body>`),
        });
      });
      const response = await page.goto(`${app.url}/`);
      expect(response!.headers()["content-security-policy"], "the site's own policy came with it").toBe(
        app.page!.policy,
      );
      await page.waitForFunction(() => typeof (window as unknown as Watched).captiveFit?.open === "function");
      const found = await page.evaluate(() => ({
        scripts: document.querySelectorAll("script").length,
        ran: (window as unknown as Watched).__markup ?? null,
      }));
      const seen = await site.violations();
      console.info(
        `a script added to the markup: ${JSON.stringify(found)} | violations ${JSON.stringify(seen)} | console ${JSON.stringify(site.policyMessages)}`,
      );
      expect(found.scripts, "the added script is in the document").toBe(2);
      expect(found.ran, "and did not run, while the page's own script did").toBeNull();
      expect(seen.length).toBe(1);
      expect(seen[0]!.effective).toMatch(/^script-src/);
      expect(site.policyMessages.join("\n")).toContain("script-src");
    } finally {
      await context.close();
    }
  });

  it("an image from another origin is refused; one from the site's own origin loads (the control)", async () => {
    const site = await openSite();
    try {
      const load = (src: string): Promise<string> =>
        site.page.evaluate(
          (address) =>
            new Promise<string>((resolve) => {
              const image = new Image();
              image.onload = () => resolve("loaded");
              image.onerror = () => resolve("refused");
              image.src = address;
            }),
          src,
        );
      expect(await load("/favicon-32.png"), "the site's own image").toBe("loaded");
      const before = heard.length;
      const outcome = await load(`${elsewhere.A}/pixel.png`);
      const seen = await site.violations();
      console.info(
        `an image from another origin: ${outcome} | violations ${JSON.stringify(seen)} | heard there ${heard.length - before}`,
      );
      expect(outcome).toBe("refused");
      expect(heard.length, "the other origin heard nothing").toBe(before);
      expect(seen.map((v) => v.effective)).toEqual(["img-src"]);
      expect(seen[0]!.blocked.startsWith(elsewhere.A)).toBe(true);
    } finally {
      await site.close();
    }
  });

  it("a fetch to another origin is refused; one to the site's own origin answers (the control)", async () => {
    const site = await openSite();
    try {
      const ask = (address: string): Promise<string> =>
        site.page.evaluate(
          (a) =>
            fetch(a).then(
              (r) => `answered ${r.status}`,
              () => "refused",
            ),
          address,
        );
      expect(await ask("/health"), "the site's own origin").toBe("answered 200");
      const before = heard.length;
      const outcome = await ask(`${elsewhere.A}/data`);
      const seen = await site.violations();
      console.info(
        `a fetch to another origin: ${outcome} | violations ${JSON.stringify(seen)} | heard there ${heard.length - before}`,
      );
      expect(outcome).toBe("refused");
      expect(heard.length, "the other origin heard nothing").toBe(before);
      expect(seen.map((v) => v.effective)).toEqual(["connect-src"]);
    } finally {
      await site.close();
    }
  });

  it("the page, and an API answer, are not shown in a frame on another origin; a page with no policy is (the control)", async () => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    try {
      /** Opens the other origin's framing page around an address; says what its one frame holds. */
      const framed = async (
        of: string,
        selector: string,
      ): Promise<{ shown: number; text: string; console: string[] }> => {
        const page = await context.newPage();
        const console_: string[] = [];
        page.on("console", (m) => {
          if (isPolicyMessage(m.text())) console_.push(m.text());
        });
        await page.goto(`${elsewhere.A}/frame?of=${encodeURIComponent(of)}`);
        await page.waitForTimeout(2500);
        const child: Frame | undefined = page.frames().find((f) => f !== page.mainFrame());
        let shown = 0;
        let text = "";
        try {
          shown = child ? await child.locator(selector).count() : 0;
          text = child ? ((await child.evaluate(() => document.body?.innerText ?? "")) as string) : "";
        } catch {
          // A frame the browser refused to fill cannot be read: nothing is shown in it.
        }
        await page.close();
        return { shown, text: text.slice(0, 80), console: console_ };
      };
      const control = await framed(`${elsewhere.B}/plain`, "#framed");
      expect(control.shown, "a page with no policy is shown in the frame").toBe(1);
      // The control for an answer that is not a page: plain text with no policy is shown in the frame, as text.
      const plain = await framed(`${elsewhere.B}/data`, "body");
      expect(plain.text, "a plain answer with no policy is shown in the frame").toBe("elsewhere");
      const page = await framed(`${app.url}/`, "#in-prem");
      const api = await framed(`${app.url}/health`, "body");
      console.info(
        `framed on another origin: the controls ${JSON.stringify(control)} and ${JSON.stringify(plain)} | the page ${JSON.stringify(page)} | /health ${JSON.stringify(api)}`,
      );
      expect(page.shown, "the page is not shown in the frame").toBe(0);
      expect(page.console.join("\n")).toContain("frame-ancestors");
      expect(api.text, "an API answer is not shown in the frame").toBe("");
      expect(api.console.join("\n")).toContain("frame-ancestors");
    } finally {
      await context.close();
    }
  });

  it("a navigation from the page to another origin carries no Referer; from a page with no policy it does (the control)", async () => {
    const refererOf = (pathAndQuery: string): string | undefined | null => {
      const hit = heard.find((h) => h.at === "B" && h.path === pathAndQuery);
      return hit ? hit.referer : null;
    };
    // The control: a link on the other origin, which sends no Referrer-Policy, to a third origin.
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    try {
      const page = await context.newPage();
      await page.goto(`${elsewhere.A}/from?to=${encodeURIComponent(`${elsewhere.B}/landing?case=control`)}`);
      await Promise.all([page.waitForURL(/case=control/), page.click("#go")]);
    } finally {
      await context.close();
    }
    expect(refererOf("/landing?case=control"), "with no policy the browser says where it came from").toBe(
      `${elsewhere.A}/`,
    );

    const site = await openSite();
    try {
      /** A link as the page writes its own links to the states' sites: a new tab, rel="noopener". */
      const addLink = (id: string, href: string, newTab: boolean): Promise<void> =>
        site.page.evaluate(
          (a) => {
            const link = document.createElement("a");
            link.id = a.id;
            link.href = a.href;
            link.textContent = a.id;
            if (a.newTab) {
              link.target = "_blank";
              link.rel = "noopener";
            }
            link.style.cssText = "position:fixed;top:0;left:0;z-index:99999;background:#fff";
            document.body.appendChild(link);
          },
          { id, href, newTab },
        );
      await addLink("leave-new-tab", `${elsewhere.B}/landing?case=new-tab`, true);
      const [popup] = await Promise.all([
        site.context.waitForEvent("page"),
        site.page.click("#leave-new-tab"),
      ]);
      await popup.waitForURL(/case=new-tab/);
      await popup.close();
      await site.page.evaluate(() => document.getElementById("leave-new-tab")!.remove());
      await addLink("leave-same-tab", `${elsewhere.B}/landing?case=same-tab`, false);
      await Promise.all([site.page.waitForURL(/case=same-tab/), site.page.click("#leave-same-tab")]);
    } finally {
      await site.close();
    }
    const newTab = refererOf("/landing?case=new-tab");
    const sameTab = refererOf("/landing?case=same-tab");
    console.info(
      `Referer heard on another origin: control ${JSON.stringify(refererOf("/landing?case=control"))} | from the page, new tab ${JSON.stringify(newTab)} | same tab ${JSON.stringify(sameTab)}`,
    );
    expect(newTab, "the request arrived, with no Referer (new tab)").toBeUndefined();
    expect(sameTab, "the request arrived, with no Referer (same tab)").toBeUndefined();
  });
});
