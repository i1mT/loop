import assert from "node:assert/strict";
import { test } from "node:test";
import { projectSetup } from "./project-setup.ts";
import type { MachineItem, ProjectItem } from "./types.ts";

const machine = (online: boolean): MachineItem => ({
  ownerId: "u", owned: true, shared: false, legacyAuth: false, id: "m-1", name: "这台电脑", os: "darwin", version: "0.4.3", lastSeen: 1, online,
  agents: [{ kind: "claude", installed: true, version: "1", acp: true, note: null, models: [], efforts: [], modelsAt: null, probePending: false, probeError: null, defaultModel: null, defaultEffort: null }],
});

const project = (extra: Partial<ProjectItem> = {}): ProjectItem => ({
  id: "p1", name: "示例", main_ref: "main", github_repo: "acme/app", machine_id: "m-1", agent: "claude", local_path: null, instructions: null, archived_at: null, created_at: 1,
  bindings: [{ machineId: "m-1", localPath: null, agent: "claude", model: null, effort: null }],
  ...extra,
});

test("环境没填时，清单标出缺项，仓库检查显示为进行中", () => {
  const view = projectSetup(project(), [machine(true)]);
  assert.equal(view.ready, false);
  assert.equal(view.items.find((item) => item.id === "preview-env")?.ok, false);
  assert.equal(view.items.find((item) => item.id === "m-1:dev")?.pending, true);
});

test("机器回报齐全且环境已填时，项目标成可以开始", () => {
  const environment = { url: "https://preview.example.com", username: "tester", password: "secret", workflow: "preview.yml" };
  const view = projectSetup(project({
    delivery_settings: { preview: environment, production: { ...environment, url: "https://app.example.com", workflow: "production.yml" } },
    setup_checks: {
      "m-1": {
        requestedAt: 1,
        checkedAt: 2,
        items: [
          { id: "access", ok: true, detail: "可以访问" },
          { id: "publish", ok: true, detail: "可以合并" },
          { id: "dev", ok: true, detail: "已有 dev" },
          { id: "preview", ok: true, detail: "会跑" },
          { id: "production", ok: true, detail: "会跑" },
        ],
      },
    },
  }), [machine(true)]);
  assert.equal(view.ready, true);
  assert.equal(view.pending, false);
});
