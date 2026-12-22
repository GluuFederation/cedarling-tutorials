import { execFileSync } from "node:child_process";
import {
  type BrowserContext,
  type BrowserContextOptions,
  test as base,
  expect,
  type Page,
} from "@playwright/test";

const test = base.extend<{
  newContext: (options?: BrowserContextOptions) => Promise<BrowserContext>;
}>({
  newContext: [
    async ({ browser }, use) => {
      const contexts: BrowserContext[] = [];
      const errors: unknown[] = [];
      try {
        await use(async (options) => {
          const context = await browser.newContext(options);
          contexts.push(context);
          return context;
        });
      } catch (error) {
        errors.push(error);
      }
      const results = await Promise.allSettled(
        contexts.map((context) => context.close()),
      );
      for (const result of results) {
        if (result.status === "rejected") errors.push(result.reason);
      }
      if (errors.length)
        throw new AggregateError(errors, "Browser context fixture failed");
    },
    { timeout: 30_000 },
  ],
});

async function signIn(
  page: Page,
  name: string,
  subject: string,
  entry = "/",
): Promise<void> {
  await page.goto(entry);
  await expect(
    page.getByRole("heading", {
      name: "P4 - Securing Editorial Publishing with Cedarling",
    }),
  ).toBeVisible();
  await page.getByRole("link", { name: new RegExp(name, "u") }).click();
  await page.getByRole("textbox", { name: "Enter any login" }).fill(subject);
  await page.getByRole("textbox", { name: "and password" }).fill("tutorial");
  await page.getByRole("button", { name: "Sign-in" }).click();
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page).toHaveURL(/localhost:17004\/articles/u);
}

async function openArticle(page: Page, title: string): Promise<void> {
  const link = page.getByRole("link", { name: new RegExp(title, "u") });
  const href = await link.getAttribute("href");
  if (!href) throw new Error(`Article link for ${title} has no destination`);
  const target = new URL(href, page.url());
  const heading = page.getByRole("heading", { name: title, exact: true });
  await link.click();
  await expect(page).toHaveURL(target.toString());
  await expect(heading).toBeVisible();
  await page.reload();
  await expect(heading).toBeVisible();
}

async function bypassDisabledButton(page: Page, name: string): Promise<void> {
  const button = page.getByRole("button", { name, exact: true });
  await expect(button).toBeDisabled();
  // Tamper with the real form to prove UI guidance is not the enforcement boundary.
  await button.evaluate((element) => element.removeAttribute("disabled"));
  await button.click();
}

async function replayForbiddenApproval(page: Page): Promise<void> {
  const articlePath = new URL(page.url()).pathname;
  const [action] = await Promise.all([
    page.waitForRequest(
      (request) =>
        request.method() === "POST" &&
        new URL(request.url()).pathname === articlePath,
      { timeout: 10_000 },
    ),
    bypassDisabledButton(page, "Approve revision"),
  ]);
  await expect(page.getByRole("status")).toContainText(
    "This action is not allowed",
  );
  // Replay the actual framework request, not a fabricated action identifier.
  const body = action.postDataBuffer();
  if (!body) throw new Error("Missing action form data");
  const actionHeader = action.headers()["next-action"];
  const response = await page.request.post(action.url(), {
    data: body,
    headers: {
      "content-type": action.headers()["content-type"],
      ...(actionHeader ? { "next-action": actionHeader } : {}),
      origin: new URL(page.url()).origin,
    },
    maxRedirects: 0,
  });
  // Hydrated actions use an RSC redirect; native forms use an HTTP redirect.
  expect(response.status()).toBe(actionHeader ? 200 : 303);
  expect(
    response.headers()[actionHeader ? "x-action-redirect" : "location"],
  ).toContain("error-forbidden");
}

test("denies the three unsafe editorial workflows and permits valid publication", async ({
  newContext,
}) => {
  test.setTimeout(60_000);

  const rileyContext = await newContext();
  const anaContext = await newContext();
  const omarContext = await newContext();
  const riley = await rileyContext.newPage();
  await test.step("Enforce author permissions in hydrated and native forms", async () => {
    const rejectedOrigin = await riley.request.post(
      "http://127.0.0.1:17004/articles/article-launch-brief",
    );
    expect(rejectedOrigin.status()).toBe(400);
    expect(await rejectedOrigin.json()).toEqual({
      error: "canonical_origin_required",
    });
    await signIn(riley, "Riley", "riley", "http://127.0.0.1:17004/");
    expect(new URL(riley.url()).hostname).toBe("localhost");
    await riley.getByRole("link", { name: "New article", exact: true }).click();
    await expect(
      riley.getByRole("heading", { name: "New article", exact: true }),
    ).toBeVisible();
    await riley
      .getByLabel("Title", { exact: true })
      .fill("Fresh editorial story");
    await riley.getByLabel("Body", { exact: true }).fill("   ");
    await riley
      .getByRole("button", { name: "Create article", exact: true })
      .click();
    await expect(riley.locator(".outcome.error")).toContainText(
      "Enter a title",
    );
    await expect(riley.getByLabel("Title", { exact: true })).toHaveValue(
      "Fresh editorial story",
    );
    await expect(riley.getByLabel("Body", { exact: true })).toHaveValue("   ");
    await riley
      .getByLabel("Body", { exact: true })
      .fill("An article created by the learner.");
    await riley
      .getByRole("button", { name: "Create article", exact: true })
      .click();
    await expect(riley.getByRole("status")).toHaveText("Article created.");
    await riley.getByRole("button", { name: "Submit for review" }).click();
    await expect(
      riley.getByRole("button", { name: "Approve revision" }),
    ).toBeDisabled();
    await openArticle(riley, "Launch brief");
    await riley.getByRole("button", { name: "Submit for review" }).click();
    await expect(riley.getByRole("status")).toContainText("Revision submitted");
    await bypassDisabledButton(riley, "Reject revision");
    await expect(riley.getByRole("status")).toContainText(
      "This action is not allowed",
    );
    await replayForbiddenApproval(riley);
    await bypassDisabledButton(riley, "Publish current revision");
    await expect(riley.getByRole("status")).toContainText(
      "This action is not allowed",
    );

    // The same Server Action can be submitted before client hydration finishes.
    const nativeContext = await newContext({
      javaScriptEnabled: false,
      storageState: await rileyContext.storageState(),
    });
    const nativePage = await nativeContext.newPage();
    await nativePage.goto(riley.url());
    await replayForbiddenApproval(nativePage);
  });

  const ana = await anaContext.newPage();
  await test.step("Bind approval and publication to the current revision", async () => {
    await signIn(ana, "Ana", "ana");
    await openArticle(ana, "Fresh editorial story");
    await expect(
      ana.getByRole("textbox", { name: "Body", exact: true }),
    ).toBeDisabled();
    await ana.getByRole("button", { name: "Approve revision" }).click();
    await ana.getByRole("button", { name: "Publish current revision" }).click();
    await expect(ana.getByRole("status")).toHaveText(
      "Current revision published.",
    );
    await openArticle(ana, "Customer migration guide");
    // Ana is allowed to approve: these denials must come from request integrity.
    for (const missing of [true, false]) {
      await ana
        .locator("form")
        .filter({
          has: ana.getByRole("button", { name: "Approve revision" }),
        })
        .locator('input[name="_csrf"]')
        .evaluate((input, remove) => {
          if (remove) input.remove();
          else (input as HTMLInputElement).value = "invalid-csrf";
        }, missing);
      await ana.getByRole("button", { name: "Approve revision" }).click();
      await expect(ana.getByRole("status")).toContainText(
        "The request could not be verified",
      );
      await ana.reload();
      await expect(ana.getByText("submitted", { exact: true })).toBeVisible();
      await expect(ana.getByText("No decision", { exact: true })).toBeVisible();
    }
    await ana.getByRole("button", { name: "Approve revision" }).click();
    await expect(ana.getByRole("status")).toContainText(
      "Exact revision approved",
    );

    await openArticle(riley, "Customer migration guide");
    await riley
      .getByLabel("Body")
      .fill("A changed migration guide that has not been approved.");
    await riley.getByRole("button", { name: "Create new draft" }).click();
    await expect(riley.getByRole("status")).toContainText("Draft saved");
    await riley.getByRole("button", { name: "Submit for review" }).click();
    await expect(riley.getByRole("status")).toContainText("Revision submitted");

    await openArticle(ana, "Customer migration guide");
    await bypassDisabledButton(ana, "Publish current revision");
    await expect(ana.getByRole("status")).toContainText(
      "This action is not allowed",
    );
    await expect(ana.getByText("Published", { exact: true })).toHaveCount(0);
    await ana.getByRole("button", { name: "Approve revision" }).click();
    await expect(ana.getByRole("status")).toContainText(
      "Exact revision approved",
    );
    await ana.getByRole("button", { name: "Publish current revision" }).click();
    await expect(ana.getByRole("status")).toContainText(
      "Current revision published",
    );
    await expect(ana.getByText("Published", { exact: true })).toBeVisible();
  });

  const omar = await omarContext.newPage();
  await test.step("Recheck reviewer authority before publication", async () => {
    await signIn(omar, "Omar", "omar");
    await openArticle(omar, "Partner announcement");
    await omar.getByRole("button", { name: "Approve revision" }).click();
    await expect(omar.getByRole("status")).toContainText(
      "Exact revision approved",
    );
    execFileSync(process.execPath, ["scripts/admin.ts", "revoke-omar"], {
      stdio: "pipe",
    });
    await openArticle(ana, "Partner announcement");
    await expect(ana.getByText("Revoked", { exact: true })).toBeVisible();
    await bypassDisabledButton(ana, "Publish current revision");
    await expect(ana.getByRole("status")).toContainText(
      "This action is not allowed",
    );
    await expect(ana.getByText("Published", { exact: true })).toHaveCount(0);
  });

  await test.step("Publish an approved revision and exercise error recovery", async () => {
    await openArticle(ana, "Editorial handbook");
    await ana.getByRole("button", { name: "Approve revision" }).click();
    await expect(ana.getByRole("status")).toContainText(
      "Exact revision approved",
    );
    await ana.getByRole("button", { name: "Publish current revision" }).click();
    await expect(ana.getByRole("status")).toContainText(
      "Current revision published",
    );
    await expect(ana).toHaveURL(/articles\/article-editorial-handbook/u);

    await ana.goto("/articles/missing");
    await expect(ana.getByRole("banner")).toHaveCount(1);
    await expect(ana.getByRole("contentinfo")).toHaveCount(1);
    await expect(
      ana.getByText("The requested article is unavailable."),
    ).toBeVisible();

    await ana.goto("/articles/article-launch-brief?revision=bad!");
    await expect(ana.getByRole("button", { name: "Try again" })).toBeVisible();
    await Promise.all([
      ana.waitForRequest(
        (request) =>
          request.method() === "GET" &&
          request.url().includes("/articles/article-launch-brief") &&
          request.headers().rsc === "1",
      ),
      ana.getByRole("button", { name: "Try again" }).click(),
    ]);
  });

  await test.step("Invalidate signed-out sessions and reject replay", async () => {
    // The account menu submits a native form, not a fetch-based Server Action.
    const session = (await rileyContext.cookies()).find(
      (cookie) => cookie.name === "p4_session",
    );
    if (!session) throw new Error("Missing signed-in session");
    await riley.getByLabel("Open account menu").click();
    const logout = riley.waitForResponse((response) =>
      response.url().endsWith("/auth/logout"),
    );
    await riley
      .getByRole("button", { name: "Sign out or change account" })
      .click();
    expect((await logout).status()).toBe(303);
    await expect(
      riley.getByRole("heading", { name: "Choose a tutorial identity" }),
    ).toBeVisible();
    const replay = await riley.request.get("/articles/article-launch-brief", {
      headers: { cookie: `p4_session=${session.value}` },
      maxRedirects: 0,
    });
    expect(replay.status()).toBe(307);
    expect(replay.headers().location).toContain("/?expired=1");
  });
});
