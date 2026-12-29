import { describe, expect, it } from "vitest";
import { createOctokitAdapter, DIFF_ACCEPT_HEADER } from "../src/github.js";

/* ── fetch falso: roteia por método + URL, sem rede ─────────────────────── */

interface RecordedCall {
  url: string;
  method: string;
  headers: Headers;
  body: unknown;
  signal: AbortSignal | null | undefined;
}

type Responder = (call: RecordedCall) => Response;

function createFakeFetch() {
  const calls: RecordedCall[] = [];
  const routes: { method: string; pattern: RegExp; respond: Responder }[] = [];

  const fetchImpl = async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const call: RecordedCall = {
      url,
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers ?? {}),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      signal: init?.signal,
    };
    calls.push(call);
    const route = routes.find((candidate) => candidate.method === call.method && candidate.pattern.test(url));
    if (route === undefined) {
      return json({ message: `Rota não simulada: ${call.method} ${url}` }, 500);
    }
    return route.respond(call);
  };

  return {
    fetch: fetchImpl as typeof fetch,
    calls,
    on(method: string, pattern: RegExp, respond: Responder): void {
      routes.push({ method, pattern, respond });
    },
  };
}

function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}

function text(body: string, contentType = "text/plain; charset=utf-8"): Response {
  return new Response(body, { status: 200, headers: { "content-type": contentType } });
}

const target = { owner: "lucas", repo: "app", number: 7 };
const prJson = {
  number: 7,
  title: "Adiciona login",
  user: { login: "maria" },
  state: "open",
  base: { ref: "main" },
  head: { sha: "abc123" },
  additions: 42,
  deletions: 3,
  changed_files: 5,
};

describe("createOctokitAdapter", () => {
  it("getPullRequest devolve os metadados mapeados", async () => {
    const fake = createFakeFetch();
    fake.on("GET", /^https:\/\/api\.github\.com\/repos\/lucas\/app\/pulls\/7(\?|$)/, (call) => {
      const accept = call.headers.get("accept") ?? "";
      return accept.includes(DIFF_ACCEPT_HEADER) ? text("diff") : json(prJson);
    });

    const pr = await createOctokitAdapter({ token: "ghp_x", fetch: fake.fetch }).getPullRequest(target);

    expect(pr).toEqual({
      number: 7,
      title: "Adiciona login",
      author: "maria",
      state: "open",
      baseRef: "main",
      headSha: "abc123",
      additions: 42,
      deletions: 3,
      changedFiles: 5,
    });
    expect(fake.calls[0]?.headers.get("authorization")).toContain("ghp_x");
    expect(fake.calls[0]?.headers.get("accept")).not.toContain(DIFF_ACCEPT_HEADER);
  });

  it("autor ausente vira string vazia e estado só é open ou closed", async () => {
    const fake = createFakeFetch();
    fake.on("GET", /\/pulls\/7$/, () =>
      json({ ...prJson, user: null, state: "closed", title: undefined, additions: undefined }),
    );

    const pr = await createOctokitAdapter({ token: "ghp_x", fetch: fake.fetch }).getPullRequest(target);

    expect(pr.author).toBe("");
    expect(pr.state).toBe("closed");
    expect(pr.title).toBe("");
    expect(pr.additions).toBe(0);
  });

  it("getPullRequestDiff pede o diff pelo header Accept e devolve texto", async () => {
    const fake = createFakeFetch();
    fake.on("GET", /\/pulls\/7$/, (call) =>
      call.headers.get("accept")?.includes(DIFF_ACCEPT_HEADER)
        ? text("diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n")
        : json(prJson),
    );

    const diff = await createOctokitAdapter({ token: "ghp_x", fetch: fake.fetch }).getPullRequestDiff(target);

    expect(diff).toContain("+++ b/x");
    expect(fake.calls[0]?.headers.get("accept")).toContain(DIFF_ACCEPT_HEADER);
  });

  it("getPullRequestDiff decoda resposta binária em texto", async () => {
    const fake = createFakeFetch();
    fake.on("GET", /\/pulls\/7$/, () =>
      new Response(new TextEncoder().encode("diff --git a/x b/x"), {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      }),
    );

    const diff = await createOctokitAdapter({ token: "ghp_x", fetch: fake.fetch }).getPullRequestDiff(target);

    expect(diff).toBe("diff --git a/x b/x");
  });

  it("getPullRequestDiff falha quando a resposta não é texto (não devolve diff vazio em silêncio)", async () => {
    const fake = createFakeFetch();
    fake.on("GET", /\/pulls\/7$/, () => json({ unexpected: true }));

    await expect(
      createOctokitAdapter({ token: "ghp_x", fetch: fake.fetch }).getPullRequestDiff(target),
    ).rejects.toThrow("formato inesperado");
  });

  describe("getFile", () => {
    it("decoda o base64 do conteúdo (com quebras de linha) no ref pedido", async () => {
      const fake = createFakeFetch();
      fake.on("GET", /\/contents\/prpulse\.yml\?ref=main$/, () =>
        json({
          type: "file",
          encoding: "base64",
          content: Buffer.from("language: en\nseverity_min: warning\n").toString("base64").replace(/(.{20})/g, "$1\n"),
        }),
      );

      const content = await createOctokitAdapter({ token: "ghp_x", fetch: fake.fetch }).getFile(
        "lucas",
        "app",
        "main",
        "prpulse.yml",
      );

      expect(content).toBe("language: en\nseverity_min: warning\n");
      expect(fake.calls[0]?.url).toContain("/contents/prpulse.yml?ref=main");
    });

    it("404 vira null", async () => {
      const fake = createFakeFetch();
      fake.on("GET", /\/contents\//, () => json({ message: "Not Found" }, 404));

      const content = await createOctokitAdapter({ token: "ghp_x", fetch: fake.fetch }).getFile(
        "lucas",
        "app",
        "main",
        "prpulse.yml",
      );

      expect(content).toBeNull();
    });

    it("caminho que é diretório vira null", async () => {
      const fake = createFakeFetch();
      fake.on("GET", /\/contents\//, () => json([{ name: "x", type: "file" }]));

      const content = await createOctokitAdapter({ token: "ghp_x", fetch: fake.fetch }).getFile(
        "lucas",
        "app",
        "main",
        "prpulse.yml",
      );

      expect(content).toBeNull();
    });

    it("outros erros propagam", async () => {
      const fake = createFakeFetch();
      fake.on("GET", /\/contents\//, () => json({ message: "Bad credentials" }, 401));

      await expect(
        createOctokitAdapter({ token: "ghp_x", fetch: fake.fetch }).getFile("lucas", "app", "main", "prpulse.yml"),
      ).rejects.toThrow("Bad credentials");
    });
  });

  describe("findBotComment", () => {
    function withComments(comments: unknown[], me = "prpulse-bot") {
      const fake = createFakeFetch();
      fake.on("GET", /\/user$/, () => json({ login: me }));
      fake.on("GET", /\/issues\/7\/comments\?per_page=100$/, () =>
        json(comments.slice(0, 2), 200, {
          link: '<https://api.github.com/repos/lucas/app/issues/7/comments?per_page=100&page=2>; rel="next"',
        }),
      );
      fake.on("GET", /\/issues\/7\/comments\?per_page=100&page=2$/, () => json(comments.slice(2)));
      return fake;
    }

    it("encontra o comentário do próprio bot que começa com o marcador, mesmo com espaço antes", async () => {
      const fake = withComments([
        { id: 1, user: { login: "maria" }, body: "<!-- prpulse:review -->\nvelho" },
        { id: 2, user: { login: "maria" }, body: "oi" },
        { id: 3, user: { login: "prpulse-bot" }, body: "  \n<!-- prpulse:review -->\natual" },
      ]);

      const found = await createOctokitAdapter({ token: "ghp_x", fetch: fake.fetch }).findBotComment(
        target,
        "<!-- prpulse:review -->",
      );

      expect(found).toEqual({ id: 3 });
      expect(fake.calls.filter((call) => call.url.endsWith("/user"))).toHaveLength(1);
    });

    it("ignora comentário com o marcador de outro autor", async () => {
      const fake = withComments([
        { id: 1, user: { login: "maria" }, body: "<!-- prpulse:review -->\ncitado" },
        { id: 2, user: { login: "prpulse-bot" }, body: "sem marcador" },
      ]);

      const found = await createOctokitAdapter({ token: "ghp_x", fetch: fake.fetch }).findBotComment(
        target,
        "<!-- prpulse:review -->",
      );

      expect(found).toBeNull();
    });

    it("para na página em que achou, sem buscar as seguintes", async () => {
      const fake = withComments([
        { id: 1, user: { login: "prpulse-bot" }, body: "<!-- prpulse:review -->\nx" },
        { id: 2, user: { login: "prpulse-bot" }, body: "<!-- prpulse:review -->\ny" },
      ]);

      await createOctokitAdapter({ token: "ghp_x", fetch: fake.fetch }).findBotComment(
        target,
        "<!-- prpulse:review -->",
      );

      expect(fake.calls.some((call) => call.url.includes("page=2"))).toBe(false);
    });

    it("cacheia o login do bot entre chamadas", async () => {
      const fake = withComments([]);
      const adapter = createOctokitAdapter({ token: "ghp_x", fetch: fake.fetch });

      await adapter.findBotComment(target, "<!-- prpulse:review -->");
      await adapter.findBotComment(target, "<!-- prpulse:review -->");

      expect(fake.calls.filter((call) => call.url.endsWith("/user"))).toHaveLength(1);
    });
  });

  it("createComment faz POST com o corpo e devolve o id numérico", async () => {
    const fake = createFakeFetch();
    fake.on("POST", /\/issues\/7\/comments$/, () => json({ id: 456 }));

    const created = await createOctokitAdapter({ token: "ghp_x", fetch: fake.fetch }).createComment(target, "corpo");

    expect(created).toEqual({ id: 456 });
    expect(fake.calls[0]?.url).toBe("https://api.github.com/repos/lucas/app/issues/7/comments");
    expect(fake.calls[0]?.body).toEqual({ body: "corpo" });
  });

  it("updateComment faz PATCH no comentário certo", async () => {
    const fake = createFakeFetch();
    fake.on("PATCH", /\/issues\/comments\/456$/, () => json({ id: 456 }));

    await createOctokitAdapter({ token: "ghp_x", fetch: fake.fetch }).updateComment("lucas", "app", 456, "novo");

    expect(fake.calls[0]?.url).toBe("https://api.github.com/repos/lucas/app/issues/comments/456");
    expect(fake.calls[0]?.body).toEqual({ body: "novo" });
  });

  it("todas as chamadas vão com timeout via AbortSignal", async () => {
    const fake = createFakeFetch();
    fake.on("GET", /\/pulls\/7$/, () => json(prJson));

    await createOctokitAdapter({ token: "ghp_x", fetch: fake.fetch, timeoutMs: 1234 }).getPullRequest(target);

    expect(fake.calls[0]?.signal).toBeInstanceOf(AbortSignal);
    expect(fake.calls[0]?.signal?.aborted).toBe(false);
  });
});
