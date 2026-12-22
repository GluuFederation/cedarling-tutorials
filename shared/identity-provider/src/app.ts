import express, { type Express } from "express";
import type Provider from "oidc-provider";

function validHost(value: string | undefined): boolean {
  const authority =
    /^(?:[a-z0-9_-]+(?:\.[a-z0-9_-]+)*\.?|\[[a-f0-9:.]+\])(?::([0-9]{1,5}))?$/iu.exec(
      value ?? "",
    );
  if (!authority || (authority[1] !== undefined && Number(authority[1]) === 0))
    return false;
  try {
    return new URL(`http://${value}`).hostname !== "";
  } catch {
    return false;
  }
}

export function createApp(provider: Provider): Express {
  const app = express();
  app.disable("x-powered-by");
  app.use((request, response, next) => {
    if (!validHost(request.headers.host)) {
      response.status(400).json({ error: "invalid_host" });
      return;
    }
    next();
  });
  app.get("/health", (_request, response) => response.json({ status: "ok" }));
  app.use(provider.callback());
  return app;
}
