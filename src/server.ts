import { Elysia } from "elysia";

const app = new Elysia();

// health check
app.get("/health", () => ({ ok: true }));

// endpoint Make.com will call
app.post("/check-availability", ({ body }) => {
  // TODO: replace with your real logic
  return { ok: true, received: body };
});

const port = Number(process.env.PORT ?? 3000);
app.listen(port);
console.log(`Elysia listening on :${port}`);
