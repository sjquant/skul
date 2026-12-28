import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { PromptClient } from "./cli";
import { createPromptClientStub } from "./cli.test-support";
import { run } from "./index";
import { readRegistryFile, writeRegistryFile } from "./registry";
import {
  formatExpectedRootInstructionDocument,
  formatRootInstructionBundleBlock,
} from "./utils/testing";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("run --global", () => {
  it("installs skills to homeDir and writes registry global section", async () => {
    // Given
    const homeDir = createHomeDir();
    writeManifest(homeDir, "github.com/user/ai-vault", "react-expert", {
      name: "react-expert",
      tools: {
        "claude-code": { skills: { path: ".claude/skills" } },
      },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "react-expert",
      ".claude/skills/react/SKILL.md",
      "# react\n",
    );

    // When
    const output = await run(["add", "--global", "react-expert"], { homeDir });

    // Then
    expect(output).toContain("Applied react-expert globally for claude-code");
    expect(
      fs.readFileSync(
        path.join(homeDir, ".claude", "skills", "react", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# react\n");

    const registry = readRegistryFile(
      path.join(homeDir, ".skul", "registry.json"),
    );
    expect(registry.global).toBeDefined();
    expect(registry.global!.desired_state).toEqual([
      expect.objectContaining({ bundle: "react-expert" }),
    ]);
    expect(
      registry.global!.materialized_state.bundles["react-expert"]!.tools[
        "claude-code"
      ]!.files,
    ).toContain(".claude/skills/react/SKILL.md");
  });

  it("remembers skipped global links on reinstall and prompts when their target changes", async () => {
    // Given an installed skill that an app has replaced with its own link
    const homeDir = createHomeDir();
    const source = "github.com/user/ai-vault";
    writeManifest(homeDir, source, "react-expert", {
      name: "react-expert",
      tools: { "claude-code": { skills: { path: ".claude/skills" } } },
    });
    writeBundleFile(
      homeDir,
      source,
      "react-expert",
      ".claude/skills/react/SKILL.md",
      "# bundled\n",
    );
    writeBundleFile(
      homeDir,
      source,
      "react-expert",
      ".claude/skills/other/SKILL.md",
      "# other\n",
    );
    await run(["add", "--global", "react-expert"], { homeDir });
    const link = path.join(homeDir, ".claude/skills/react");
    const external = path.join(homeDir, "app-skill");
    fs.mkdirSync(external);
    fs.writeFileSync(path.join(external, "SKILL.md"), "app original");
    fs.rmSync(link, { recursive: true });
    fs.symlinkSync(external, link);
    const resolveSymlinkConflict = vi.fn(async () => ({
      action: "skip" as const,
    }));

    // When a refresh skips the app-owned skill
    await run(["add", "--global", "react-expert"], {
      homeDir,
      prompts: createPromptStub({ resolveSymlinkConflict }),
    });

    // Then refresh leaves the app intact and relinquishes ownership of its files
    expect(resolveSymlinkConflict).toHaveBeenCalledExactlyOnceWith(
      ".claude/skills/react",
      external,
    );
    expect(fs.readlinkSync(link)).toBe(external);
    expect(fs.readFileSync(path.join(external, "SKILL.md"), "utf8")).toBe(
      "app original",
    );
    const registry = readRegistryFile(
      path.join(homeDir, ".skul/registry.json"),
    );
    expect(
      registry.global?.materialized_state.bundles["react-expert"]?.tools[
        "claude-code"
      ]?.files,
    ).toEqual([".claude/skills/other/SKILL.md"]);

    // When the bundle is reinstalled without an interactive prompt
    await run(["add", "--global", "react-expert"], { homeDir });

    // Then the saved skip preserves the app's link
    expect(fs.readlinkSync(link)).toBe(external);

    // When the link changes and the user chooses Skul ownership
    fs.unlinkSync(link);
    fs.symlinkSync(`${external}-new`, link);
    await run(["add", "--global", "react-expert"], {
      homeDir,
      prompts: createPromptStub({
        resolveSymlinkConflict: async () => ({ action: "replace" }),
      }),
    });

    // Then Skul installs its copy without changing the app's copy
    expect(fs.lstatSync(link).isDirectory()).toBe(true);
    expect(fs.readFileSync(path.join(link, "SKILL.md"), "utf8")).toBe(
      "# bundled\n",
    );
    expect(fs.readFileSync(path.join(external, "SKILL.md"), "utf8")).toBe(
      "app original",
    );
  });

  it.each([
    {
      name: "headless refusal",
      prompts: () => undefined,
      error: /Symlink conflict:[\s\S]*headless mode/,
    },
    {
      name: "cancellation",
      error: /Symlink conflict cancelled/,
      prompts: () =>
        createPromptStub({
          resolveSymlinkConflict: async () => {
            throw new Error("Symlink conflict cancelled");
          },
        }),
    },
  ])("preserves installed files and registry on refresh $name even with yes", async ({
    prompts,
    error,
  }) => {
    // Given an installed bundle with an ordinary skill and an app-owned link
    const homeDir = createHomeDir();
    const source = "github.com/user/ai-vault";
    writeManifest(homeDir, source, "react-expert", {
      name: "react-expert",
      tools: { "claude-code": { skills: { path: ".claude/skills" } } },
    });
    writeBundleFile(
      homeDir,
      source,
      "react-expert",
      ".claude/skills/react/SKILL.md",
      "# bundled\n",
    );
    writeBundleFile(
      homeDir,
      source,
      "react-expert",
      ".claude/skills/other/SKILL.md",
      "# other\n",
    );
    await run(["add", "--global", "react-expert"], { homeDir });
    const registryFile = path.join(homeDir, ".skul/registry.json");
    const beforeRegistry = fs.readFileSync(registryFile, "utf8");
    const external = path.join(homeDir, "app-skill");
    const link = path.join(homeDir, ".claude/skills/react");
    fs.mkdirSync(external);
    fs.rmSync(link, { recursive: true });
    fs.symlinkSync(external, link);

    // Exercise automatic non-TTY detection without the explicit headless env flag.
    const terminalProperties = [process.stdin, process.stdout].map(
      (stream) => ({
        stream,
        descriptor: Object.getOwnPropertyDescriptor(stream, "isTTY"),
      }),
    );
    vi.stubEnv("SKUL_NO_TUI", undefined);
    try {
      for (const { stream } of terminalProperties) {
        Object.defineProperty(stream, "isTTY", {
          configurable: true,
          value: false,
        });
      }

      // When refresh cannot resolve the symlink choice
      await expect(
        run(["add", "--global", "react-expert", "--yes"], {
          homeDir,
          prompts: prompts(),
        }),
      ).rejects.toThrow(error);
    } finally {
      for (const { stream, descriptor } of terminalProperties) {
        if (descriptor) Object.defineProperty(stream, "isTTY", descriptor);
        else Reflect.deleteProperty(stream, "isTTY");
      }
      vi.unstubAllEnvs();
    }

    // Then no installed files, registry state, or external files have changed
    expect(fs.readlinkSync(link)).toBe(external);
    expect(fs.readdirSync(external)).toEqual([]);
    expect(
      fs.readFileSync(
        path.join(homeDir, ".claude/skills/other/SKILL.md"),
        "utf8",
      ),
    ).toBe("# other\n");
    expect(fs.readFileSync(registryFile, "utf8")).toBe(beforeRegistry);
  });

  it("keeps a skipped shared root-instruction link intact during synchronization and removal", async () => {
    // Given an existing owner of a root instruction now replaced by an app link
    const homeDir = createHomeDir();
    const source = "github.com/user/ai-vault";
    for (const bundle of ["first", "second"]) {
      writeManifest(homeDir, source, bundle, {
        name: bundle,
        tools: { "claude-code": { root_instruction: { path: "CLAUDE.md" } } },
      });
      writeBundleFile(homeDir, source, bundle, "CLAUDE.md", `# ${bundle}\n`);
    }
    const link = path.join(homeDir, ".claude/CLAUDE.md");
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.writeFileSync(link, "user base\n");
    await run(["add", "--global", "first"], { homeDir });
    const external = path.join(homeDir, "app-instructions.md");
    fs.writeFileSync(external, "app original\n");
    fs.unlinkSync(link);
    fs.symlinkSync(external, link);
    const resolveSymlinkConflict = vi.fn(async () => ({
      action: "skip" as const,
    }));

    // When another bundle skips that path and the first owner is later removed
    await run(["add", "--global", "second"], {
      homeDir,
      prompts: createPromptStub({ resolveSymlinkConflict }),
    });
    expect(fs.readFileSync(external, "utf8")).toBe("app original\n");
    await run(["remove", "--global", "first"], {
      homeDir,
      prompts: createPromptStub(),
    });

    // Then neither shared-content synchronization nor base restoration writes through the link
    expect(resolveSymlinkConflict).toHaveBeenCalledExactlyOnceWith(
      ".claude/CLAUDE.md",
      external,
    );
    expect(fs.readlinkSync(link)).toBe(external);
    expect(fs.readFileSync(external, "utf8")).toBe("app original\n");
  });

  it("removes stale ownership when a managed directory has become a file", async () => {
    // Given a skill directory replaced by an ordinary file
    const homeDir = createHomeDir();
    const source = "github.com/user/ai-vault";
    writeManifest(homeDir, source, "react-expert", {
      name: "react-expert",
      tools: { "claude-code": { skills: { path: ".claude/skills" } } },
    });
    writeBundleFile(
      homeDir,
      source,
      "react-expert",
      ".claude/skills/react/SKILL.md",
      "# bundled\n",
    );
    await run(["add", "--global", "react-expert"], { homeDir });
    const directory = path.join(homeDir, ".claude/skills/react");
    fs.rmSync(directory, { recursive: true });
    fs.writeFileSync(directory, "replacement file");

    // When the user removes the installed bundle
    await run(["remove", "--global", "react-expert"], {
      homeDir,
      prompts: createPromptStub(),
    });

    // Then cleanup succeeds and drops its stale ownership
    const registry = readRegistryFile(
      path.join(homeDir, ".skul/registry.json"),
    );
    expect(
      registry.global?.materialized_state.bundles["react-expert"],
    ).toBeUndefined();
  });

  it("deletes a globally installed file even when the home directory commits it", async () => {
    // Given a home directory that is itself a Git repository — a dotfiles repo —
    // holding a committed globally installed skill
    const homeDir = createHomeDir();
    execFileSync("git", ["init", "--initial-branch=main"], { cwd: homeDir });
    execFileSync("git", ["config", "user.email", "skul@example.com"], {
      cwd: homeDir,
    });
    execFileSync("git", ["config", "user.name", "Skul Test"], { cwd: homeDir });
    writeManifest(homeDir, "github.com/user/ai-vault", "react-expert", {
      name: "react-expert",
      tools: { "claude-code": { skills: { path: ".claude/skills" } } },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "react-expert",
      ".claude/skills/react/SKILL.md",
      "# react\n",
    );
    await run(["add", "--global", "react-expert"], { homeDir });
    execFileSync("git", ["add", "-f", ".claude/skills/react/SKILL.md"], {
      cwd: homeDir,
    });
    execFileSync("git", ["commit", "-m", "commit the skill"], { cwd: homeDir });

    // When the bundle is removed globally
    await run(["remove", "--global", "react-expert", "-y"], { homeDir });

    // Then it is gone: a home directory is not a repository root Skul reasons
    // about, so the committed-file restore deliberately stays out of this path
    expect(
      fs.existsSync(
        path.join(homeDir, ".claude", "skills", "react", "SKILL.md"),
      ),
    ).toBe(false);
  });

  it("installs agents to homeDir under .claude/agents", async () => {
    // Given
    const homeDir = createHomeDir();
    writeManifest(homeDir, "github.com/user/ai-vault", "react-expert", {
      name: "react-expert",
      tools: {
        "claude-code": { agents: { path: ".claude/agents" } },
      },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "react-expert",
      ".claude/agents/reviewer.md",
      "# reviewer\n",
    );

    // When
    await run(["add", "--global", "react-expert"], { homeDir });

    // Then
    expect(
      fs.readFileSync(
        path.join(homeDir, ".claude", "agents", "reviewer.md"),
        "utf8",
      ),
    ).toBe("# reviewer\n");
  });

  it("appends root instruction content to ~/.claude/CLAUDE.md with markers", async () => {
    // Given
    const homeDir = createHomeDir();
    writeManifest(homeDir, "github.com/user/ai-vault", "react-expert", {
      name: "react-expert",
      tools: {
        "claude-code": { root_instruction: { path: "CLAUDE.md" } },
      },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "react-expert",
      "CLAUDE.md",
      "# React guidance\n",
    );

    // When
    await run(["add", "--global", "react-expert"], { homeDir });

    // Then: CLAUDE.md appears at ~/.claude/CLAUDE.md with bundle markers
    const claudePath = path.join(homeDir, ".claude", "CLAUDE.md");
    expect(fs.existsSync(claudePath)).toBe(true);
    const content = fs.readFileSync(claudePath, "utf8");
    expect(content).toBe(
      formatExpectedRootInstructionDocument(
        formatRootInstructionBundleBlock(
          "react-expert",
          "# React guidance\n",
          "github.com/user/ai-vault",
        ),
      ),
    );

    const registry = readRegistryFile(
      path.join(homeDir, ".skul", "registry.json"),
    );
    // No pre-existing file, so base contents are not recorded in the registry.
    expect(
      registry.global!.materialized_state.root_instruction_base_contents,
    ).toBeUndefined();
  });

  it("captures non-empty base content before appending bundle markers", async () => {
    // Given
    const homeDir = createHomeDir();
    const claudePath = path.join(homeDir, ".claude", "CLAUDE.md");
    fs.mkdirSync(path.dirname(claudePath), { recursive: true });
    fs.writeFileSync(claudePath, "# My personal rules\n");

    writeManifest(homeDir, "github.com/user/ai-vault", "react-expert", {
      name: "react-expert",
      tools: {
        "claude-code": { root_instruction: { path: "CLAUDE.md" } },
      },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "react-expert",
      "CLAUDE.md",
      "# React guidance\n",
    );

    // When
    await run(["add", "--global", "react-expert"], { homeDir });

    // Then: base content is preserved and bundle block is appended
    const content = fs.readFileSync(claudePath, "utf8");
    expect(content).toBe(
      formatExpectedRootInstructionDocument(
        "# My personal rules\n",
        formatRootInstructionBundleBlock(
          "react-expert",
          "# React guidance\n",
          "github.com/user/ai-vault",
        ),
      ),
    );

    const registry = readRegistryFile(
      path.join(homeDir, ".skul", "registry.json"),
    );
    expect(
      registry.global!.materialized_state.root_instruction_base_contents![
        ".claude/CLAUDE.md"
      ],
    ).toBe("# My personal rules\n");
  });

  it("replaces and later restores existing global root instruction content", async () => {
    // Given
    const homeDir = createHomeDir();
    const claudePath = path.join(homeDir, ".claude", "CLAUDE.md");
    fs.mkdirSync(path.dirname(claudePath), { recursive: true });
    fs.writeFileSync(claudePath, "# Existing global rules\n");

    writeManifest(homeDir, "github.com/user/ai-vault", "react-expert", {
      name: "react-expert",
      root_instruction_mode: "replace",
      tools: {
        "claude-code": { root_instruction: { path: "CLAUDE.md" } },
      },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "react-expert",
      "CLAUDE.md",
      "# React guidance\n",
    );

    // When
    await run(["add", "--global", "react-expert"], {
      homeDir,
      prompts: createPromptClientStub(),
    });

    // Then
    expect(fs.readFileSync(claudePath, "utf8")).toBe(
      formatExpectedRootInstructionDocument(
        formatRootInstructionBundleBlock(
          "react-expert",
          "# React guidance\n",
          "github.com/user/ai-vault",
        ),
      ),
    );

    // When: reset restores the base, then apply reuses manifest mode.
    await run(["reset", "--global"], {
      homeDir,
      prompts: createPromptStub(),
    });
    expect(fs.readFileSync(claudePath, "utf8")).toBe(
      "# Existing global rules\n",
    );
    await run(["apply", "--global"], {
      homeDir,
      prompts: createPromptStub(),
    });

    // When
    await run(["remove", "--global", "react-expert"], { homeDir });

    // Then
    expect(fs.readFileSync(claudePath, "utf8")).toBe(
      "# Existing global rules\n",
    );
  });

  it("restores base content when removing a bundle that owns the root instruction", async () => {
    // Given
    const homeDir = createHomeDir();
    const claudePath = path.join(homeDir, ".claude", "CLAUDE.md");
    fs.mkdirSync(path.dirname(claudePath), { recursive: true });
    fs.writeFileSync(claudePath, "# My personal rules\n");

    writeManifest(homeDir, "github.com/user/ai-vault", "react-expert", {
      name: "react-expert",
      tools: {
        "claude-code": { root_instruction: { path: "CLAUDE.md" } },
      },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "react-expert",
      "CLAUDE.md",
      "# React guidance\n",
    );
    await run(["add", "--global", "react-expert"], { homeDir });

    // When
    await run(["remove", "--global", "react-expert"], {
      homeDir,
      prompts: createPromptStub(),
    });

    // Then: base content is restored
    expect(fs.readFileSync(claudePath, "utf8")).toBe("# My personal rules\n");

    const registry = readRegistryFile(
      path.join(homeDir, ".skul", "registry.json"),
    );
    expect(registry.global).toBeUndefined();
  });

  it("removes skill files and updates registry when removing a bundle", async () => {
    // Given
    const homeDir = createHomeDir();
    writeManifest(homeDir, "github.com/user/ai-vault", "react-expert", {
      name: "react-expert",
      tools: { "claude-code": { skills: { path: ".claude/skills" } } },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "react-expert",
      ".claude/skills/react/SKILL.md",
      "# react\n",
    );
    await run(["add", "--global", "react-expert"], { homeDir });
    expect(
      pathExists(path.join(homeDir, ".claude", "skills", "react", "SKILL.md")),
    ).toBe(true);

    // When
    await run(["remove", "--global", "react-expert"], {
      homeDir,
      prompts: createPromptStub(),
    });

    // Then
    expect(
      pathExists(path.join(homeDir, ".claude", "skills", "react", "SKILL.md")),
    ).toBe(false);
    const registry = readRegistryFile(
      path.join(homeDir, ".skul", "registry.json"),
    );
    expect(registry.global).toBeUndefined();
  });

  it("removes every global bundle when remove global uses all", async () => {
    // Given
    const homeDir = createHomeDir();
    writeManifest(homeDir, "github.com/user/ai-vault", "react-expert", {
      name: "react-expert",
      tools: { "claude-code": { skills: { path: ".claude/skills" } } },
    });
    writeManifest(homeDir, "github.com/user/ai-vault", "repo-standards", {
      name: "repo-standards",
      tools: { codex: { skills: { path: ".agents/skills" } } },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "react-expert",
      ".claude/skills/react/SKILL.md",
      "# react\n",
    );
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "repo-standards",
      ".agents/skills/next-task/SKILL.md",
      "# next task\n",
    );
    await run(["add", "--global", "react-expert"], { homeDir });
    await run(["add", "--global", "repo-standards"], { homeDir });

    // When
    await expect(
      run(["remove", "--global", "--all"], {
        homeDir,
        prompts: createPromptStub(),
      }),
    ).resolves.toBe(
      "Removed global react-expert\nRemoved global repo-standards",
    );

    // Then
    expect(
      pathExists(path.join(homeDir, ".claude", "skills", "react", "SKILL.md")),
    ).toBe(false);
    expect(
      pathExists(
        path.join(homeDir, ".agents", "skills", "next-task", "SKILL.md"),
      ),
    ).toBe(false);
    expect(
      readRegistryFile(path.join(homeDir, ".skul", "registry.json")).global,
    ).toBeUndefined();
  });

  it("dry-runs removing every global bundle without deleting files or registry state", async () => {
    // Given
    const homeDir = createHomeDir();
    writeManifest(homeDir, "github.com/user/ai-vault", "react-expert", {
      name: "react-expert",
      tools: { "claude-code": { skills: { path: ".claude/skills" } } },
    });
    writeManifest(homeDir, "github.com/user/ai-vault", "repo-standards", {
      name: "repo-standards",
      tools: { codex: { skills: { path: ".agents/skills" } } },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "react-expert",
      ".claude/skills/react/SKILL.md",
      "# react\n",
    );
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "repo-standards",
      ".agents/skills/next-task/SKILL.md",
      "# next task\n",
    );
    await run(["add", "--global", "react-expert"], { homeDir });
    await run(["add", "--global", "repo-standards"], { homeDir });
    const registryBefore = readRegistryFile(
      path.join(homeDir, ".skul", "registry.json"),
    );

    // When
    await expect(
      run(["remove", "--global", "--all", "--dry-run"], {
        homeDir,
        prompts: createPromptStub(),
      }),
    ).resolves.toBe(
      [
        "DRY RUN: Would remove global react-expert (1 file(s))",
        "  .claude/skills/react/SKILL.md",
        "DRY RUN: Would remove global repo-standards (1 file(s))",
        "  .agents/skills/next-task/SKILL.md",
      ].join("\n"),
    );

    // Then
    expect(
      fs.readFileSync(
        path.join(homeDir, ".claude", "skills", "react", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# react\n");
    expect(
      fs.readFileSync(
        path.join(homeDir, ".agents", "skills", "next-task", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# next task\n");
    expect(
      readRegistryFile(path.join(homeDir, ".skul", "registry.json")),
    ).toEqual(registryBefore);
  });

  it("removes every global bundle from one source when source-scoped global remove uses all", async () => {
    // Given
    const homeDir = createHomeDir();
    writeManifest(homeDir, "github.com/sjquant/ghosts", "core", {
      name: "core",
      tools: { codex: { skills: { path: ".agents/skills" } } },
    });
    writeBundleFile(
      homeDir,
      "github.com/sjquant/ghosts",
      "core",
      ".agents/skills/wdd/SKILL.md",
      "# wdd\n",
    );
    writeManifest(homeDir, "github.com/other/ai-vault", "extras", {
      name: "extras",
      tools: { "claude-code": { skills: { path: ".claude/skills" } } },
    });
    writeBundleFile(
      homeDir,
      "github.com/other/ai-vault",
      "extras",
      ".claude/skills/other/SKILL.md",
      "# other\n",
    );
    await run(["add", "--global", "github.com/sjquant/ghosts", "core"], {
      homeDir,
    });
    await run(["add", "--global", "github.com/other/ai-vault", "extras"], {
      homeDir,
    });

    // When
    await expect(
      run(["remove", "--global", "github.com/sjquant/ghosts", "--all"], {
        homeDir,
        prompts: createPromptStub(),
      }),
    ).resolves.toBe("Removed global core");

    // Then
    expect(
      pathExists(
        path.join(homeDir, ".config", "opencode", "agent", "wdd", "SKILL.md"),
      ),
    ).toBe(false);
    expect(
      fs.readFileSync(
        path.join(homeDir, ".claude", "skills", "other", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# other\n");
    expect(
      readRegistryFile(path.join(homeDir, ".skul", "registry.json")).global,
    ).toEqual({
      desired_state: [
        {
          bundle: "extras",
          source: "github.com/other/ai-vault",
          protocol: "https",
          tools: ["claude-code"],
        },
      ],
      materialized_state: {
        bundles: {
          extras: expect.objectContaining({
            source: "github.com/other/ai-vault",
          }),
        },
      },
    });
  });

  it("prompts before removing a modified global managed file when remove global all is used", async () => {
    // Given
    const homeDir = createHomeDir();
    const confirmManagedFileRemoval = vi.fn(async () => false);
    writeManifest(homeDir, "github.com/user/ai-vault", "react-expert", {
      name: "react-expert",
      tools: { "claude-code": { skills: { path: ".claude/skills" } } },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "react-expert",
      ".claude/skills/react/SKILL.md",
      "# react\n",
    );
    await run(["add", "--global", "react-expert"], { homeDir });
    fs.writeFileSync(
      path.join(homeDir, ".claude", "skills", "react", "SKILL.md"),
      "# modified\n",
    );

    // When / Then
    await expect(
      run(["remove", "--global", "--all"], {
        homeDir,
        prompts: createPromptStub({ confirmManagedFileRemoval }),
      }),
    ).rejects.toThrowError(
      /Removal aborted because a modified managed file was kept/,
    );
    expect(confirmManagedFileRemoval).toHaveBeenCalledWith(
      ".claude/skills/react/SKILL.md",
      "remove",
    );
    expect(
      fs.readFileSync(
        path.join(homeDir, ".claude", "skills", "react", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# modified\n");
  });

  it("does not remove a same-named global bundle from a different explicit source", async () => {
    // Given
    const homeDir = createHomeDir();
    writeManifest(homeDir, "github.com/user/ai-vault", "react-expert", {
      name: "react-expert",
      tools: { "claude-code": { skills: { path: ".claude/skills" } } },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "react-expert",
      ".claude/skills/react/SKILL.md",
      "# react\n",
    );
    await run(["add", "--global", "github.com/user/ai-vault", "react-expert"], {
      homeDir,
    });
    const selectBundle = vi.fn().mockResolvedValue({
      bundle: "react-expert",
      source: "github.com/other/ai-vault",
    });

    // When / Then
    await expect(
      run(["remove", "--global", "github.com/other/ai-vault", "react-expert"], {
        homeDir,
        prompts: createPromptStub({ selectBundle }),
      }),
    ).rejects.toThrowError(/Bundle not found in global active set/);
    expect(selectBundle).not.toHaveBeenCalled();
    expect(
      fs.readFileSync(
        path.join(homeDir, ".claude", "skills", "react", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# react\n");
  });

  it("selects an active source-scoped global bundle from state when removing by source", async () => {
    // Given
    const homeDir = createHomeDir();
    writeManifest(homeDir, "github.com/user/ai-vault", "react-expert", {
      name: "react-expert",
      tools: { "claude-code": { skills: { path: ".claude/skills" } } },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "react-expert",
      ".claude/skills/react/SKILL.md",
      "# react\n",
    );
    await run(["add", "--global", "github.com/user/ai-vault", "react-expert"], {
      homeDir,
    });
    const selectBundle = vi.fn().mockResolvedValue({
      bundle: "react-expert",
      source: "github.com/user/ai-vault",
    });
    fs.rmSync(path.join(homeDir, ".skul", "library", "github.com", "user"), {
      recursive: true,
      force: true,
    });

    // When
    await expect(
      run(["remove", "--global", "github.com/user/ai-vault"], {
        homeDir,
        prompts: createPromptStub({ selectBundle }),
      }),
    ).resolves.toBe("Removed global react-expert");

    // Then
    expect(selectBundle).not.toHaveBeenCalled();
    expect(
      pathExists(path.join(homeDir, ".claude", "skills", "react", "SKILL.md")),
    ).toBe(false);
    expect(
      readRegistryFile(path.join(homeDir, ".skul", "registry.json")).global,
    ).toBeUndefined();
  });

  it("keeps same-named global desired bundles from other sources during source-scoped remove", async () => {
    // Given
    const homeDir = createHomeDir();
    writeManifest(homeDir, "github.com/user/ai-vault", "react-expert", {
      name: "react-expert",
      tools: { "claude-code": { skills: { path: ".claude/skills" } } },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "react-expert",
      ".claude/skills/react/SKILL.md",
      "# react\n",
    );
    await run(["add", "--global", "github.com/user/ai-vault", "react-expert"], {
      homeDir,
    });
    const registryFile = path.join(homeDir, ".skul", "registry.json");
    const registry = readRegistryFile(registryFile);
    registry.global!.desired_state.push({
      bundle: "react-expert",
      source: "github.com/other/ai-vault",
      protocol: "https",
    });
    writeRegistryFile(registryFile, registry);

    // When
    await expect(
      run(["remove", "--global", "github.com/user/ai-vault", "react-expert"], {
        homeDir,
        prompts: createPromptStub(),
      }),
    ).resolves.toBe("Removed global react-expert");

    // Then
    expect(readRegistryFile(registryFile).global?.desired_state).toEqual([
      {
        bundle: "react-expert",
        source: "github.com/other/ai-vault",
        protocol: "https",
      },
    ]);
  });

  it("removes all globally managed files on reset --global", async () => {
    // Given
    const homeDir = createHomeDir();
    writeManifest(homeDir, "github.com/user/ai-vault", "react-expert", {
      name: "react-expert",
      tools: { "claude-code": { skills: { path: ".claude/skills" } } },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "react-expert",
      ".claude/skills/react/SKILL.md",
      "# react\n",
    );
    writeManifest(homeDir, "github.com/user/ai-vault", "next-expert", {
      name: "next-expert",
      tools: { "claude-code": { skills: { path: ".claude/skills" } } },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "next-expert",
      ".claude/skills/next/SKILL.md",
      "# next\n",
    );
    await run(["add", "--global", "react-expert"], { homeDir });
    await run(["add", "--global", "next-expert"], { homeDir });

    // When
    const output = await run(["reset", "--global"], {
      homeDir,
      prompts: createPromptStub(),
    });

    // Then
    expect(output).toContain("Reset globally managed Skul files");
    expect(
      pathExists(path.join(homeDir, ".claude", "skills", "react", "SKILL.md")),
    ).toBe(false);
    expect(
      pathExists(path.join(homeDir, ".claude", "skills", "next", "SKILL.md")),
    ).toBe(false);

    const registry = readRegistryFile(
      path.join(homeDir, ".skul", "registry.json"),
    );
    expect(registry.global!.materialized_state.bundles).toEqual({});
    expect(registry.global!.desired_state).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ bundle: "react-expert" }),
        expect.objectContaining({ bundle: "next-expert" }),
      ]),
    );
  });

  it("restores base content on reset --global when a root instruction was managed", async () => {
    // Given
    const homeDir = createHomeDir();
    const claudePath = path.join(homeDir, ".claude", "CLAUDE.md");
    fs.mkdirSync(path.dirname(claudePath), { recursive: true });
    fs.writeFileSync(claudePath, "# My personal rules\n");

    writeManifest(homeDir, "github.com/user/ai-vault", "react-expert", {
      name: "react-expert",
      tools: {
        "claude-code": { root_instruction: { path: "CLAUDE.md" } },
      },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "react-expert",
      "CLAUDE.md",
      "# React guidance\n",
    );
    await run(["add", "--global", "react-expert"], { homeDir });

    // When
    await run(["reset", "--global"], { homeDir, prompts: createPromptStub() });

    // Then: base content restored
    expect(fs.readFileSync(claudePath, "utf8")).toBe("# My personal rules\n");
  });

  it("composes two bundles sharing ~/.claude/CLAUDE.md and decomposes correctly", async () => {
    // Given
    const homeDir = createHomeDir();
    const claudePath = path.join(homeDir, ".claude", "CLAUDE.md");

    writeManifest(homeDir, "github.com/user/ai-vault", "react-expert", {
      name: "react-expert",
      tools: {
        "claude-code": { root_instruction: { path: "CLAUDE.md" } },
      },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "react-expert",
      "CLAUDE.md",
      "# React guidance\n",
    );
    writeManifest(homeDir, "github.com/user/ai-vault", "next-expert", {
      name: "next-expert",
      tools: {
        "claude-code": { root_instruction: { path: "CLAUDE.md" } },
      },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "next-expert",
      "CLAUDE.md",
      "# Next.js guidance\n",
    );

    // When: add both bundles
    await run(["add", "--global", "react-expert"], { homeDir });
    await run(["add", "--global", "next-expert"], { homeDir });

    // Then: both bundle blocks appear in ~/.claude/CLAUDE.md
    const composedContent = fs.readFileSync(claudePath, "utf8");
    expect(composedContent).toContain("SKUL:BUNDLE react-expert");
    expect(composedContent).toContain("SKUL:BUNDLE next-expert");
    expect(composedContent).toContain("# React guidance");
    expect(composedContent).toContain("# Next.js guidance");

    // When: remove first bundle
    await run(["remove", "--global", "react-expert"], {
      homeDir,
      prompts: createPromptStub(),
    });

    // Then: only second bundle remains
    const afterRemove = fs.readFileSync(claudePath, "utf8");
    expect(afterRemove).not.toContain("SKUL:BUNDLE react-expert");
    expect(afterRemove).toContain("SKUL:BUNDLE next-expert");
    expect(afterRemove).not.toContain("# React guidance");
    expect(afterRemove).toContain("# Next.js guidance");

    // When: remove second bundle
    await run(["remove", "--global", "next-expert"], {
      homeDir,
      prompts: createPromptStub(),
    });

    // Then: file is deleted (or empty base content restored)
    expect(pathExists(claudePath)).toBe(false);
  });

  it("reports global status with installed bundles", async () => {
    // Given
    const homeDir = createHomeDir();
    writeManifest(homeDir, "github.com/user/ai-vault", "react-expert", {
      name: "react-expert",
      tools: { "claude-code": { skills: { path: ".claude/skills" } } },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "react-expert",
      ".claude/skills/react/SKILL.md",
      "# react\n",
    );
    await run(["add", "--global", "react-expert"], { homeDir });

    // When
    const output = await run(["status", "--global"], { homeDir });

    // Then
    expect(output).toContain("react-expert");
    expect(output).toContain("claude-code");
  });

  it("reports empty global status when no bundles are installed", async () => {
    // Given
    const homeDir = createHomeDir();

    // When
    const output = await run(["status", "--global"], { homeDir });

    // Then
    expect(output).toContain("Global Desired State");
    expect(output).toContain("Configured: no");
  });

  it("applies bundles from desired_state after reset --global", async () => {
    // Given
    const homeDir = createHomeDir();
    writeManifest(homeDir, "github.com/user/ai-vault", "react-expert", {
      name: "react-expert",
      tools: { "claude-code": { skills: { path: ".claude/skills" } } },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "react-expert",
      ".claude/skills/react/SKILL.md",
      "# react\n",
    );
    await run(["add", "--global", "react-expert"], { homeDir });
    await run(["reset", "--global"], { homeDir });
    expect(
      pathExists(path.join(homeDir, ".claude", "skills", "react", "SKILL.md")),
    ).toBe(false);

    // When
    const output = await run(["apply", "--global"], { homeDir });

    // Then
    expect(output).toContain("Applied react-expert");
    expect(
      fs.readFileSync(
        path.join(homeDir, ".claude", "skills", "react", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# react\n");
  });

  it("does not require a git repository", async () => {
    // Given
    const homeDir = createHomeDir();
    const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), "skul-nogit-"));
    tempDirs.push(nonGitDir);
    writeManifest(homeDir, "github.com/user/ai-vault", "react-expert", {
      name: "react-expert",
      tools: { "claude-code": { skills: { path: ".claude/skills" } } },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "react-expert",
      ".claude/skills/react/SKILL.md",
      "# react\n",
    );

    // When / Then: runs without error even outside a git repository
    await expect(
      run(["add", "--global", "react-expert"], { homeDir, cwd: nonGitDir }),
    ).resolves.toContain("Applied react-expert globally for claude-code");
  });

  it("status, remove, and reset --global work without a git repository", async () => {
    // Given: a bundle installed globally, cwd is outside any git repo
    const homeDir = createHomeDir();
    const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), "skul-nogit-"));
    tempDirs.push(nonGitDir);
    writeManifest(homeDir, "github.com/user/ai-vault", "react-expert", {
      name: "react-expert",
      tools: { "claude-code": { skills: { path: ".claude/skills" } } },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "react-expert",
      ".claude/skills/react/SKILL.md",
      "# react\n",
    );
    await run(["add", "--global", "react-expert"], { homeDir, cwd: nonGitDir });

    // When / Then: status, remove, and reset all work without a git repo
    await expect(
      run(["status", "--global"], { homeDir, cwd: nonGitDir }),
    ).resolves.toContain("react-expert");

    await expect(
      run(["remove", "--global", "react-expert"], {
        homeDir,
        cwd: nonGitDir,
        prompts: createPromptStub(),
      }),
    ).resolves.toBeDefined();

    // Re-install for reset test
    await run(["add", "--global", "react-expert"], { homeDir, cwd: nonGitDir });
    await expect(
      run(["reset", "--global"], {
        homeDir,
        cwd: nonGitDir,
        prompts: createPromptStub(),
      }),
    ).resolves.toContain("Reset");
  });

  it("installs a codex-only bundle globally", async () => {
    // Given
    const homeDir = createHomeDir();
    writeManifest(homeDir, "github.com/user/ai-vault", "codex-only", {
      name: "codex-only",
      tools: { codex: { skills: { path: ".agents/skills" } } },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "codex-only",
      ".agents/skills/task/SKILL.md",
      "# task\n",
    );

    // When
    const output = await run(["add", "--global", "codex-only"], { homeDir });

    // Then
    expect(output).toContain("Applied codex-only globally for codex");
    expect(
      pathExists(path.join(homeDir, ".agents", "skills", "task", "SKILL.md")),
    ).toBe(true);
  });

  it("installs opencode content to its global config directory", async () => {
    // Given
    const homeDir = createHomeDir();
    writeManifest(homeDir, "github.com/user/ai-vault", "opencode-only", {
      name: "opencode-only",
      tools: {
        opencode: {
          skills: { path: ".opencode/skills" },
          commands: { path: ".opencode/commands" },
          root_instruction: { path: "AGENTS.md" },
        },
      },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "opencode-only",
      ".opencode/skills/review/SKILL.md",
      "# review\n",
    );
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "opencode-only",
      ".opencode/commands/check.md",
      "# check\n",
    );
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "opencode-only",
      "AGENTS.md",
      "# OpenCode guidance\n",
    );

    // When
    const output = await run(["add", "--global", "opencode-only"], {
      homeDir,
    });

    // Then
    expect(output).toContain("Applied opencode-only globally for opencode");
    expect(
      pathExists(
        path.join(
          homeDir,
          ".config",
          "opencode",
          "skills",
          "review",
          "SKILL.md",
        ),
      ),
    ).toBe(true);
    expect(
      pathExists(
        path.join(homeDir, ".config", "opencode", "commands", "check.md"),
      ),
    ).toBe(true);
    expect(
      fs.readFileSync(
        path.join(homeDir, ".config", "opencode", "AGENTS.md"),
        "utf8",
      ),
    ).toContain("# OpenCode guidance");
  });

  it("passes the relative conflict path to the callback for remapped global canonical targets", async () => {
    // Given
    const homeDir = createHomeDir();
    const resolveFileConflict = vi.fn().mockResolvedValue({
      action: "overwrite",
    });
    writeManifest(homeDir, "github.com/user/ai-vault", "opencode-canonical", {
      name: "opencode-canonical",
      tools: { opencode: { skills: { path: "skills" } } },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "opencode-canonical",
      "skills/review/SKILL.md",
      "---\nname: review\ndescription: Review code\n---\nReview carefully.\n",
    );
    fs.mkdirSync(
      path.join(homeDir, ".config", "opencode", "skills", "review"),
      { recursive: true },
    );
    fs.writeFileSync(
      path.join(homeDir, ".config", "opencode", "skills", "review", "SKILL.md"),
      "user file\n",
    );

    // When
    const output = await run(
      ["add", "--global", "opencode-canonical", "--agent", "opencode"],
      {
        homeDir,
        prompts: createPromptStub({ resolveFileConflict }),
      },
    );

    // Then
    expect(output).toContain(
      "Applied opencode-canonical globally for opencode",
    );
    // Then: callback is called once for the skill item relative to the tool target root
    expect(resolveFileConflict).toHaveBeenCalledWith("review");
    // Then: bundle file overwrites the user's file at the same location
    expect(
      fs.readFileSync(
        path.join(
          homeDir,
          ".config",
          "opencode",
          "skills",
          "review",
          "SKILL.md",
        ),
        "utf8",
      ),
    ).toContain("Review carefully.");
    expect(
      pathExists(
        path.join(
          homeDir,
          ".config",
          "opencode",
          "p-skills",
          "review",
          "SKILL.md",
        ),
      ),
    ).toBe(false);
  });

  it("applies only selected bundle items in global mode", async () => {
    // Given
    const homeDir = createHomeDir();
    const selectBundleItems = vi.fn().mockResolvedValue(["skills/review"]);
    writeManifest(homeDir, "github.com/user/ai-vault", "codex-only", {
      name: "codex-only",
      tools: { codex: { skills: { path: ".agents/skills" } } },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "codex-only",
      ".agents/skills/next-task/SKILL.md",
      "# next task\n",
    );
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "codex-only",
      ".agents/skills/review/SKILL.md",
      "# review\n",
    );

    // When
    const output = await run(
      ["add", "--global", "codex-only", "--agent", "codex", "--select-items"],
      {
        homeDir,
        prompts: createPromptStub({ selectBundleItems }),
      },
    );

    // Then
    expect(output).toContain(
      "Applied codex-only globally for codex: skills/review",
    );
    expect(selectBundleItems).toHaveBeenCalledWith(
      ["skills/next-task", "skills/review"],
      [],
    );
    expect(
      pathExists(
        path.join(homeDir, ".agents", "skills", "next-task", "SKILL.md"),
      ),
    ).toBe(false);
    expect(
      fs.readFileSync(
        path.join(homeDir, ".agents", "skills", "review", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# review\n");

    const registry = readRegistryFile(
      path.join(homeDir, ".skul", "registry.json"),
    );
    expect(registry.global!.desired_state[0]!.items).toEqual(["skills/review"]);
    expect(
      registry.global!.materialized_state.bundles["codex-only"]!.tools.codex!
        .items,
    ).toEqual(["skills/review"]);
  });

  it("offers refs-only subdirectory bundle items across global source selection", async () => {
    // Given
    const homeDir = createHomeDir();
    const selectBundleItemChoices = vi.fn(
      async (choices: Array<{ value: string }>) =>
        choices.map((choice) => choice.value),
    );
    writeBundleFile(
      homeDir,
      "github.com/fivetaku/insane-search",
      "insane-search",
      "skills/insane-search/SKILL.md",
      "---\nname: insane-search\ndescription: Search fast\n---\nSearch fast.\n",
    );
    writeBundleFile(
      homeDir,
      "github.com/sjquant/ghosts",
      "vendors",
      "skul.refs.json",
      JSON.stringify({
        refs: [
          {
            target: "skills",
            name: "insane-search",
            source: "fivetaku/insane-search",
          },
        ],
      }),
    );

    // When
    const output = await run(
      [
        "add",
        "sjquant/ghosts",
        "--global",
        "--select-items",
        "--agent",
        "codex",
      ],
      {
        homeDir,
        prompts: createPromptStub({ selectBundleItemChoices }),
      },
    );

    // Then
    expect(output).toContain(
      "Applied vendors globally for codex: skills/insane-search",
    );
    expect(selectBundleItemChoices).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          label: "vendors: skills/insane-search",
        }),
      ],
      [],
      "install",
    );
    expect(
      fs.readFileSync(
        path.join(homeDir, ".agents", "skills", "insane-search", "SKILL.md"),
        "utf8",
      ),
    ).toContain("Search fast.");
  });

  it("offers only active bundle items when removing selected global items", async () => {
    // Given
    const homeDir = createHomeDir();
    const selectBundleItemChoices = vi.fn(
      async (choices: Array<{ value: string }>) =>
        choices.map((choice) => choice.value),
    );
    const selectBundleFromSelections = vi.fn(async () => {
      throw new Error("selectBundleFromSelections should not be called");
    });
    writeManifest(homeDir, "github.com/user/ai-vault", "codex-only", {
      name: "codex-only",
      tools: { codex: { skills: { path: ".agents/skills" } } },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "codex-only",
      ".agents/skills/next-task/SKILL.md",
      "# next task\n",
    );
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "codex-only",
      ".agents/skills/review/SKILL.md",
      "# review\n",
    );
    await run(
      [
        "add",
        "--global",
        "codex-only",
        "--agent",
        "codex",
        "--include",
        "skills/next-task",
      ],
      { homeDir },
    );

    // When
    await expect(
      run(["remove", "--global", "codex-only", "--select-items"], {
        homeDir,
        prompts: createPromptStub({
          selectBundleFromSelections,
          selectBundleItemChoices,
        }),
      }),
    ).resolves.toBe("Removed codex-only: skills/next-task from global bundles");

    // Then
    expect(selectBundleFromSelections).not.toHaveBeenCalled();
    expect(selectBundleItemChoices).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          label: "github.com/user/ai-vault / codex-only: skills/next-task",
        }),
      ],
      [],
      "remove",
    );
    expect(
      pathExists(
        path.join(homeDir, ".agents", "skills", "next-task", "SKILL.md"),
      ),
    ).toBe(false);
    expect(
      readRegistryFile(path.join(homeDir, ".skul", "registry.json")).global,
    ).toBeUndefined();
  });

  it("selects removable items across global bundles without selecting a bundle first", async () => {
    // Given
    const homeDir = createHomeDir();
    const selectBundleFromSelections = vi.fn(async () => {
      throw new Error("selectBundleFromSelections should not be called");
    });
    const selectBundleItemChoices = vi.fn(
      async (choices: Array<{ value: string; label: string }>) =>
        choices
          .filter(
            (choice) =>
              choice.label.endsWith("core: skills/review") ||
              choice.label.endsWith("extras: skills/audit"),
          )
          .map((choice) => choice.value),
    );
    writeManifest(homeDir, "github.com/user/ai-vault", "core", {
      name: "core",
      tools: { codex: { skills: { path: ".agents/skills" } } },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "core",
      ".agents/skills/next-task/SKILL.md",
      "# next task\n",
    );
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "core",
      ".agents/skills/review/SKILL.md",
      "# review\n",
    );
    writeManifest(homeDir, "github.com/user/ai-vault", "extras", {
      name: "extras",
      tools: { codex: { skills: { path: ".agents/skills" } } },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "extras",
      ".agents/skills/audit/SKILL.md",
      "# audit\n",
    );
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "extras",
      ".agents/skills/plan/SKILL.md",
      "# plan\n",
    );
    await run(
      [
        "add",
        "--global",
        "github.com/user/ai-vault",
        "core",
        "--agent",
        "codex",
      ],
      {
        homeDir,
        prompts: createPromptStub(),
      },
    );
    await run(
      [
        "add",
        "--global",
        "github.com/user/ai-vault",
        "extras",
        "--agent",
        "codex",
      ],
      {
        homeDir,
        prompts: createPromptStub(),
      },
    );

    // When
    await expect(
      run(["remove", "--global", "--select-items"], {
        homeDir,
        prompts: createPromptStub({
          selectBundleFromSelections,
          selectBundleItemChoices,
        }),
      }),
    ).resolves.toBe(
      "Removed core: skills/review, extras: skills/audit from global bundles",
    );

    // Then
    expect(selectBundleFromSelections).not.toHaveBeenCalled();
    expect(selectBundleItemChoices).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          label: "github.com/user/ai-vault / core: skills/next-task",
        }),
        expect.objectContaining({
          label: "github.com/user/ai-vault / core: skills/review",
        }),
        expect.objectContaining({
          label: "github.com/user/ai-vault / extras: skills/audit",
        }),
        expect.objectContaining({
          label: "github.com/user/ai-vault / extras: skills/plan",
        }),
      ],
      [],
      "remove",
    );
    expect(
      pathExists(path.join(homeDir, ".agents", "skills", "review", "SKILL.md")),
    ).toBe(false);
    expect(
      pathExists(path.join(homeDir, ".agents", "skills", "audit", "SKILL.md")),
    ).toBe(false);
    expect(
      fs.readFileSync(
        path.join(homeDir, ".agents", "skills", "next-task", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# next task\n");
    expect(
      fs.readFileSync(
        path.join(homeDir, ".agents", "skills", "plan", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# plan\n");
    expect(
      readRegistryFile(path.join(homeDir, ".skul", "registry.json")).global!
        .desired_state,
    ).toEqual([
      {
        bundle: "core",
        source: "github.com/user/ai-vault",
        tools: ["codex"],
        items: ["skills/next-task"],
        protocol: "https",
      },
      {
        bundle: "extras",
        source: "github.com/user/ai-vault",
        tools: ["codex"],
        items: ["skills/plan"],
        protocol: "https",
      },
    ]);
  });

  it("removes included items across global bundles without selecting a bundle first", async () => {
    // Given
    const homeDir = createHomeDir();
    const selectBundleFromSelections = vi.fn(async () => {
      throw new Error("selectBundleFromSelections should not be called");
    });
    const selectBundleItemChoices = vi.fn(async () => {
      throw new Error("selectBundleItemChoices should not be called");
    });
    writeManifest(homeDir, "github.com/user/ai-vault", "core", {
      name: "core",
      tools: { codex: { skills: { path: ".agents/skills" } } },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "core",
      ".agents/skills/next-task/SKILL.md",
      "# next task\n",
    );
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "core",
      ".agents/skills/review/SKILL.md",
      "# review\n",
    );
    writeManifest(homeDir, "github.com/user/ai-vault", "extras", {
      name: "extras",
      tools: { codex: { skills: { path: ".agents/skills" } } },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "extras",
      ".agents/skills/audit/SKILL.md",
      "# audit\n",
    );
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "extras",
      ".agents/skills/plan/SKILL.md",
      "# plan\n",
    );
    await run(
      [
        "add",
        "--global",
        "github.com/user/ai-vault",
        "core",
        "--agent",
        "codex",
      ],
      {
        homeDir,
        prompts: createPromptStub(),
      },
    );
    await run(
      [
        "add",
        "--global",
        "github.com/user/ai-vault",
        "extras",
        "--agent",
        "codex",
      ],
      {
        homeDir,
        prompts: createPromptStub(),
      },
    );

    // When
    await expect(
      run(
        [
          "remove",
          "--global",
          "--include",
          "skills/review",
          "--include",
          "skills/audit",
        ],
        {
          homeDir,
          prompts: createPromptStub({
            selectBundleFromSelections,
            selectBundleItemChoices,
          }),
        },
      ),
    ).resolves.toBe(
      "Removed core: skills/review, extras: skills/audit from global bundles",
    );

    // Then
    expect(selectBundleFromSelections).not.toHaveBeenCalled();
    expect(selectBundleItemChoices).not.toHaveBeenCalled();
    expect(
      pathExists(path.join(homeDir, ".agents", "skills", "review", "SKILL.md")),
    ).toBe(false);
    expect(
      pathExists(path.join(homeDir, ".agents", "skills", "audit", "SKILL.md")),
    ).toBe(false);
    expect(
      fs.readFileSync(
        path.join(homeDir, ".agents", "skills", "next-task", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# next task\n");
    expect(
      fs.readFileSync(
        path.join(homeDir, ".agents", "skills", "plan", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# plan\n");
  });

  it("cleans up global bundles fully removed by included items", async () => {
    // Given
    const homeDir = createHomeDir();
    writeManifest(homeDir, "github.com/user/ai-vault", "core", {
      name: "core",
      tools: { codex: { skills: { path: ".agents/skills" } } },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "core",
      ".agents/skills/review/SKILL.md",
      "# review\n",
    );
    writeManifest(homeDir, "github.com/user/ai-vault", "extras", {
      name: "extras",
      tools: { codex: { skills: { path: ".agents/skills" } } },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "extras",
      ".agents/skills/audit/SKILL.md",
      "# audit\n",
    );
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "extras",
      ".agents/skills/plan/SKILL.md",
      "# plan\n",
    );
    await run(
      [
        "add",
        "--global",
        "github.com/user/ai-vault",
        "core",
        "--agent",
        "codex",
      ],
      {
        homeDir,
        prompts: createPromptStub(),
      },
    );
    await run(
      [
        "add",
        "--global",
        "github.com/user/ai-vault",
        "extras",
        "--agent",
        "codex",
      ],
      {
        homeDir,
        prompts: createPromptStub(),
      },
    );

    // When
    await expect(
      run(
        [
          "remove",
          "--global",
          "--include",
          "skills/review",
          "--include",
          "skills/audit",
        ],
        {
          homeDir,
          prompts: createPromptStub(),
        },
      ),
    ).resolves.toBe(
      "Removed core: skills/review, extras: skills/audit from global bundles",
    );

    // Then
    expect(
      pathExists(path.join(homeDir, ".agents", "skills", "review", "SKILL.md")),
    ).toBe(false);
    expect(
      pathExists(path.join(homeDir, ".agents", "skills", "audit", "SKILL.md")),
    ).toBe(false);
    expect(
      fs.readFileSync(
        path.join(homeDir, ".agents", "skills", "plan", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# plan\n");
    const globalState = readRegistryFile(
      path.join(homeDir, ".skul", "registry.json"),
    ).global!;
    expect(globalState.desired_state).toEqual([
      {
        bundle: "extras",
        source: "github.com/user/ai-vault",
        tools: ["codex"],
        items: ["skills/plan"],
        protocol: "https",
      },
    ]);
    expect(globalState.materialized_state.bundles.core).toBeUndefined();
    expect(
      globalState.materialized_state.bundles.extras?.tools.codex?.items,
    ).toEqual(["skills/plan"]);
  });

  it("returns JSON global status when --json is passed", async () => {
    // Given
    const homeDir = createHomeDir();
    writeManifest(homeDir, "github.com/user/ai-vault", "react-expert", {
      name: "react-expert",
      tools: { "claude-code": { skills: { path: ".claude/skills" } } },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "react-expert",
      ".claude/skills/react/SKILL.md",
      "# react\n",
    );
    await run(["add", "--global", "react-expert"], { homeDir });

    // When
    const output = await run(["status", "--global", "--json"], { homeDir });
    const parsed = JSON.parse(output);

    // Then
    expect(parsed.desired_state).toEqual([
      expect.objectContaining({ bundle: "react-expert" }),
    ]);
    expect(
      parsed.materialized.bundles["react-expert"].tools["claude-code"].files,
    ).toContain(".claude/skills/react/SKILL.md");
  });

  it("dry-runs remove --global without deleting files", async () => {
    // Given
    const homeDir = createHomeDir();
    writeManifest(homeDir, "github.com/user/ai-vault", "react-expert", {
      name: "react-expert",
      tools: { "claude-code": { skills: { path: ".claude/skills" } } },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "react-expert",
      ".claude/skills/react/SKILL.md",
      "# react\n",
    );
    await run(["add", "--global", "react-expert"], { homeDir });

    // When
    const output = await run(
      ["remove", "--global", "--dry-run", "react-expert"],
      {
        homeDir,
        prompts: createPromptStub(),
      },
    );

    // Then
    expect(output).toContain("DRY RUN");
    expect(output).toContain("react-expert");
    expect(
      pathExists(path.join(homeDir, ".claude", "skills", "react", "SKILL.md")),
    ).toBe(true);
  });

  it("dry-runs reset --global without deleting files", async () => {
    // Given
    const homeDir = createHomeDir();
    writeManifest(homeDir, "github.com/user/ai-vault", "react-expert", {
      name: "react-expert",
      tools: { "claude-code": { skills: { path: ".claude/skills" } } },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "react-expert",
      ".claude/skills/react/SKILL.md",
      "# react\n",
    );
    await run(["add", "--global", "react-expert"], { homeDir });

    // When
    const output = await run(["reset", "--global", "--dry-run"], {
      homeDir,
      prompts: createPromptStub(),
    });

    // Then
    expect(output).toContain("DRY RUN");
    expect(
      pathExists(path.join(homeDir, ".claude", "skills", "react", "SKILL.md")),
    ).toBe(true);
  });

  it("writes Copilot root instruction to ~/.copilot/copilot-instructions.md", async () => {
    // Given
    const homeDir = createHomeDir();
    writeManifest(homeDir, "github.com/user/ai-vault", "team-guide", {
      name: "team-guide",
      tools: {
        copilot: { root_instruction: { path: "AGENTS.md" } },
      },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "team-guide",
      "AGENTS.md",
      "# Copilot guidance\n",
    );

    // When
    const output = await run(["add", "--global", "team-guide"], { homeDir });

    // Then: root instruction lands at the CLI's own global path
    expect(output).toContain("Applied team-guide globally for copilot");
    const targetPath = path.join(
      homeDir,
      ".copilot",
      "copilot-instructions.md",
    );
    expect(fs.existsSync(targetPath)).toBe(true);
    expect(fs.readFileSync(targetPath, "utf8")).toBe(
      formatExpectedRootInstructionDocument(
        formatRootInstructionBundleBlock(
          "team-guide",
          "# Copilot guidance\n",
          "github.com/user/ai-vault",
        ),
      ),
    );
  });

  it("writes antigravity root instruction to ~/.gemini/GEMINI.md", async () => {
    // Given
    const homeDir = createHomeDir();
    writeManifest(homeDir, "github.com/user/ai-vault", "team-guide", {
      name: "team-guide",
      tools: {
        antigravity: { root_instruction: { path: "AGENTS.md" } },
      },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "team-guide",
      "AGENTS.md",
      "# Gemini guidance\n",
    );

    // When
    const output = await run(["add", "--global", "team-guide"], { homeDir });

    // Then: root instruction lands at the antigravity-native global path
    expect(output).toContain("Applied team-guide globally for antigravity");
    const targetPath = path.join(homeDir, ".gemini", "GEMINI.md");
    expect(fs.existsSync(targetPath)).toBe(true);
    expect(fs.readFileSync(targetPath, "utf8")).toBe(
      formatExpectedRootInstructionDocument(
        formatRootInstructionBundleBlock(
          "team-guide",
          "# Gemini guidance\n",
          "github.com/user/ai-vault",
        ),
      ),
    );
  });

  it.each([
    ["grok", "AGENTS.md", ".grok/AGENTS.md"],
    ["qwen", "QWEN.md", ".qwen/QWEN.md"],
    ["cline", "AGENTS.md", ".agents/AGENTS.md"],
    ["kimi", "AGENTS.md", ".kimi-code/AGENTS.md"],
    ["zcode", "AGENTS.md", ".zcode/AGENTS.md"],
  ] as const)("writes %s global instructions to %s", async (tool, sourceFile, targetFile) => {
    // Given a bundle with root instructions for the selected tool
    const homeDir = createHomeDir();
    writeManifest(homeDir, "github.com/user/ai-vault", "team-guide", {
      name: "team-guide",
      tools: { [tool]: { root_instruction: { path: sourceFile } } },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "team-guide",
      sourceFile,
      "# Shared guidance\n",
    );

    // When the bundle is installed globally
    await run(["add", "--global", "--agent", tool, "team-guide"], {
      homeDir,
    });

    // Then the tool receives its own user-level instruction file
    expect(fs.readFileSync(path.join(homeDir, targetFile), "utf8")).toBe(
      formatExpectedRootInstructionDocument(
        formatRootInstructionBundleBlock(
          "team-guide",
          "# Shared guidance\n",
          "github.com/user/ai-vault",
        ),
      ),
    );
  });

  it("installs Antigravity CLI skills and nested agents into their global paths", async () => {
    // Given
    const homeDir = createHomeDir();
    writeManifest(homeDir, "github.com/user/ai-vault", "team-guide", {
      name: "team-guide",
      tools: {
        antigravity: {
          skills: { path: ".agents/skills" },
          agents: { path: ".agents/agents" },
        },
      },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "team-guide",
      ".agents/skills/reviewer/SKILL.md",
      "# native skill\n",
    );
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "team-guide",
      ".agents/agents/reviewer/agent.md",
      "# native agent\n",
    );

    // When
    await run(["add", "--global", "team-guide"], { homeDir });

    // Then
    expect(
      fs.readFileSync(
        path.join(
          homeDir,
          ".gemini",
          "antigravity-cli",
          "skills",
          "reviewer",
          "SKILL.md",
        ),
        "utf8",
      ),
    ).toBe("# native skill\n");
    expect(
      fs.readFileSync(
        path.join(
          homeDir,
          ".gemini",
          "config",
          "agents",
          "reviewer",
          "agent.md",
        ),
        "utf8",
      ),
    ).toBe("# native agent\n");
  });

  it("splits a bundle supporting both Copilot and antigravity into their respective global paths", async () => {
    // Given
    const homeDir = createHomeDir();
    writeManifest(homeDir, "github.com/user/ai-vault", "team-guide", {
      name: "team-guide",
      tools: {
        copilot: { root_instruction: { path: "AGENTS.md" } },
        antigravity: { root_instruction: { path: "AGENTS.md" } },
      },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "team-guide",
      "AGENTS.md",
      "# Shared AI guidance\n",
    );

    // When
    await run(["add", "--global", "team-guide"], { homeDir });

    // Then: Copilot goes to .copilot/copilot-instructions.md
    const copilotPath = path.join(
      homeDir,
      ".copilot",
      "copilot-instructions.md",
    );
    expect(fs.existsSync(copilotPath)).toBe(true);
    expect(fs.readFileSync(copilotPath, "utf8")).toContain(
      "# Shared AI guidance",
    );

    // Then: antigravity goes to .gemini/GEMINI.md — a different file
    const antigravityPath = path.join(homeDir, ".gemini", "GEMINI.md");
    expect(fs.existsSync(antigravityPath)).toBe(true);
    expect(fs.readFileSync(antigravityPath, "utf8")).toContain(
      "# Shared AI guidance",
    );

    // Paths must be different files
    expect(copilotPath).not.toBe(antigravityPath);
  });

  it("selects agents before opening a global source-scoped bundle picker", async () => {
    // Given
    const homeDir = createHomeDir();
    const promptOrder: string[] = [];
    const selectAgents = vi.fn().mockImplementation(async () => {
      promptOrder.push("agents");
      return ["codex"];
    });
    const selectBundle = vi.fn().mockImplementation(async () => {
      promptOrder.push("bundle");
      return {
        bundle: "core",
        source: "github.com/sjquant/ghosts",
      };
    });
    writeManifest(homeDir, "github.com/sjquant/ghosts", "core", {
      name: "core",
      tools: {
        "claude-code": { skills: { path: ".claude/skills" } },
        codex: { skills: { path: ".agents/skills" } },
      },
    });
    writeManifest(homeDir, "github.com/sjquant/ghosts", "sandbox", {
      name: "sandbox",
      tools: {
        "claude-code": { skills: { path: ".claude/skills" } },
        codex: { skills: { path: ".agents/skills" } },
      },
    });
    writeBundleFile(
      homeDir,
      "github.com/sjquant/ghosts",
      "core",
      ".claude/skills/wdd/SKILL.md",
      "# claude wdd\n",
    );
    writeBundleFile(
      homeDir,
      "github.com/sjquant/ghosts",
      "core",
      ".agents/skills/wdd/SKILL.md",
      "# codex wdd\n",
    );

    // When
    await expect(
      run(["add", "--global", "sjquant/ghosts"], {
        homeDir,
        prompts: createPromptStub({ selectAgents, selectBundle }),
      }),
    ).resolves.toBe("Applied core globally for codex");

    // Then
    expect(promptOrder).toEqual(["agents", "bundle"]);
    expect(selectAgents).toHaveBeenCalledWith(["claude-code", "codex"]);
    expect(selectBundle).toHaveBeenCalledWith("github.com/sjquant/ghosts", [
      "codex",
    ]);
    expect(
      fs.readFileSync(
        path.join(homeDir, ".agents", "skills", "wdd", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# codex wdd\n");
    expect(
      pathExists(path.join(homeDir, ".claude", "skills", "wdd", "SKILL.md")),
    ).toBe(false);
  });

  it("selects items across global source-scoped bundles without selecting a bundle first", async () => {
    // Given
    const homeDir = createHomeDir();
    const promptOrder: string[] = [];
    const selectAgents = vi.fn().mockImplementation(async () => {
      promptOrder.push("agents");
      return ["codex"];
    });
    const selectBundle = vi.fn(async () => {
      throw new Error("selectBundle should not be called");
    });
    const selectBundleItemChoices = vi.fn(
      async (choices: Array<{ value: string; label: string }>) => {
        promptOrder.push("items");
        return choices
          .filter(
            (choice) =>
              choice.label.endsWith("core: skills/wdd") ||
              choice.label.endsWith("sandbox: skills/audit"),
          )
          .map((choice) => choice.value);
      },
    );
    writeManifest(homeDir, "github.com/sjquant/ghosts", "core", {
      name: "core",
      tools: {
        "claude-code": { skills: { path: ".claude/skills" } },
        codex: { skills: { path: ".agents/skills" } },
      },
    });
    writeBundleFile(
      homeDir,
      "github.com/sjquant/ghosts",
      "core",
      ".claude/skills/wdd/SKILL.md",
      "# claude wdd\n",
    );
    writeBundleFile(
      homeDir,
      "github.com/sjquant/ghosts",
      "core",
      ".agents/skills/wdd/SKILL.md",
      "# codex wdd\n",
    );
    writeManifest(homeDir, "github.com/sjquant/ghosts", "sandbox", {
      name: "sandbox",
      tools: {
        "claude-code": { skills: { path: ".claude/skills" } },
        codex: { skills: { path: ".agents/skills" } },
      },
    });
    writeBundleFile(
      homeDir,
      "github.com/sjquant/ghosts",
      "sandbox",
      ".claude/skills/audit/SKILL.md",
      "# claude audit\n",
    );
    writeBundleFile(
      homeDir,
      "github.com/sjquant/ghosts",
      "sandbox",
      ".agents/skills/audit/SKILL.md",
      "# codex audit\n",
    );

    // When
    await expect(
      run(["add", "--global", "sjquant/ghosts", "--select-items"], {
        homeDir,
        prompts: createPromptStub({
          selectAgents,
          selectBundle,
          selectBundleItemChoices,
        }),
      }),
    ).resolves.toBe(
      "Applied core globally for codex: skills/wdd\nApplied sandbox globally for codex: skills/audit",
    );

    // Then
    expect(promptOrder).toEqual(["agents", "items"]);
    expect(selectBundle).not.toHaveBeenCalled();
    expect(selectAgents).toHaveBeenCalledWith(["claude-code", "codex"]);
    expect(selectBundleItemChoices).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          label: "core: skills/wdd",
        }),
        expect.objectContaining({
          label: "sandbox: skills/audit",
        }),
      ],
      [],
      "install",
    );
    expect(
      fs.readFileSync(
        path.join(homeDir, ".agents", "skills", "wdd", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# codex wdd\n");
    expect(
      fs.readFileSync(
        path.join(homeDir, ".agents", "skills", "audit", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# codex audit\n");
    expect(
      pathExists(path.join(homeDir, ".claude", "skills", "wdd", "SKILL.md")),
    ).toBe(false);
  });

  it("replaces existing global items when selecting source-scoped bundle items", async () => {
    // Given
    const homeDir = createHomeDir();
    const selectBundle = vi.fn(async () => {
      throw new Error("selectBundle should not be called");
    });
    const selectBundleItemChoices = vi.fn(
      async (choices: Array<{ value: string; label: string }>) =>
        choices
          .filter((choice) => choice.label.endsWith("core: skills/review"))
          .map((choice) => choice.value),
    );
    writeManifest(homeDir, "github.com/sjquant/ghosts", "core", {
      name: "core",
      tools: { codex: { skills: { path: ".agents/skills" } } },
    });
    writeBundleFile(
      homeDir,
      "github.com/sjquant/ghosts",
      "core",
      ".agents/skills/review/SKILL.md",
      "# review\n",
    );
    writeBundleFile(
      homeDir,
      "github.com/sjquant/ghosts",
      "core",
      ".agents/skills/wdd/SKILL.md",
      "# wdd\n",
    );
    writeManifest(homeDir, "github.com/sjquant/ghosts", "sandbox", {
      name: "sandbox",
      tools: { codex: { skills: { path: ".agents/skills" } } },
    });
    await run(
      [
        "add",
        "--global",
        "github.com/sjquant/ghosts",
        "core",
        "--agent",
        "codex",
        "--include",
        "skills/review",
        "--include",
        "skills/wdd",
      ],
      {
        homeDir,
        prompts: createPromptStub(),
      },
    );

    // When
    await expect(
      run(["add", "--global", "sjquant/ghosts", "--select-items"], {
        homeDir,
        prompts: createPromptStub({
          selectBundle,
          selectBundleItemChoices,
        }),
      }),
    ).resolves.toBe("Applied core globally for codex: skills/review");

    // Then
    expect(selectBundle).not.toHaveBeenCalled();
    expect(
      fs.readFileSync(
        path.join(homeDir, ".agents", "skills", "review", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# review\n");
    expect(
      pathExists(path.join(homeDir, ".agents", "skills", "wdd", "SKILL.md")),
    ).toBe(false);
    expect(
      readRegistryFile(path.join(homeDir, ".skul", "registry.json")).global!
        .desired_state,
    ).toEqual([
      {
        bundle: "core",
        source: "github.com/sjquant/ghosts",
        tools: ["codex"],
        items: ["skills/review"],
        protocol: "https",
      },
    ]);
  });

  it("removes an existing global source-scoped bundle when all of its items are deselected", async () => {
    // Given
    const homeDir = createHomeDir();
    let initiallySelectedLabels: string[] = [];
    const selectBundle = vi.fn(async () => {
      throw new Error("selectBundle should not be called");
    });
    const selectBundleItemChoices = vi.fn(
      async (
        choices: Array<{ value: string; label: string }>,
        selectedValues: string[],
      ) => {
        initiallySelectedLabels = choices
          .filter((choice) => selectedValues.includes(choice.value))
          .map((choice) => choice.label);

        return choices
          .filter((choice) => choice.label === "sandbox: skills/review")
          .map((choice) => choice.value);
      },
    );
    writeManifest(homeDir, "github.com/sjquant/ghosts", "core", {
      name: "core",
      tools: { codex: { skills: { path: ".agents/skills" } } },
    });
    writeBundleFile(
      homeDir,
      "github.com/sjquant/ghosts",
      "core",
      ".agents/skills/review/SKILL.md",
      "# review\n",
    );
    writeBundleFile(
      homeDir,
      "github.com/sjquant/ghosts",
      "core",
      ".agents/skills/wdd/SKILL.md",
      "# wdd\n",
    );
    writeManifest(homeDir, "github.com/sjquant/ghosts", "sandbox", {
      name: "sandbox",
      tools: { codex: { skills: { path: ".agents/skills" } } },
    });
    writeBundleFile(
      homeDir,
      "github.com/sjquant/ghosts",
      "sandbox",
      ".agents/skills/review/SKILL.md",
      "# sandbox review\n",
    );
    await run(
      [
        "add",
        "--global",
        "github.com/sjquant/ghosts",
        "core",
        "--agent",
        "codex",
        "--include",
        "skills/review",
        "--include",
        "skills/wdd",
      ],
      {
        homeDir,
        prompts: createPromptStub(),
      },
    );

    // When
    await expect(
      run(["add", "--global", "sjquant/ghosts", "--select-items"], {
        homeDir,
        prompts: createPromptStub({
          selectBundle,
          selectBundleItemChoices,
        }),
      }),
    ).resolves.toBe(
      "Removed global core\nApplied sandbox globally for codex: skills/review",
    );

    // Then
    expect(selectBundle).not.toHaveBeenCalled();
    expect(initiallySelectedLabels).toEqual([
      "core: skills/review",
      "core: skills/wdd",
    ]);
    expect(
      pathExists(path.join(homeDir, ".agents", "skills", "wdd", "SKILL.md")),
    ).toBe(false);
    expect(
      fs.readFileSync(
        path.join(homeDir, ".agents", "skills", "review", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# sandbox review\n");
    expect(
      readRegistryFile(path.join(homeDir, ".skul", "registry.json")).global!
        .desired_state,
    ).toEqual([
      {
        bundle: "sandbox",
        source: "github.com/sjquant/ghosts",
        tools: ["codex"],
        items: ["skills/review"],
        protocol: "https",
      },
    ]);
  });

  it("keeps other global agents when a partial-agent source-scoped item selection deselects a bundle", async () => {
    // Given
    const homeDir = createHomeDir();
    const selectAgents = vi.fn().mockResolvedValue(["codex"]);
    const selectBundle = vi.fn(async () => {
      throw new Error("selectBundle should not be called");
    });
    const selectBundleItemChoices = vi.fn(
      async (choices: Array<{ value: string; label: string }>) =>
        choices
          .filter((choice) => choice.label === "sandbox: skills/audit")
          .map((choice) => choice.value),
    );
    writeManifest(homeDir, "github.com/sjquant/ghosts", "core", {
      name: "core",
      tools: {
        "claude-code": { skills: { path: ".claude/skills" } },
        codex: { skills: { path: ".agents/skills" } },
      },
    });
    writeBundleFile(
      homeDir,
      "github.com/sjquant/ghosts",
      "core",
      ".claude/skills/review/SKILL.md",
      "# claude review\n",
    );
    writeBundleFile(
      homeDir,
      "github.com/sjquant/ghosts",
      "core",
      ".agents/skills/review/SKILL.md",
      "# codex review\n",
    );
    writeManifest(homeDir, "github.com/sjquant/ghosts", "sandbox", {
      name: "sandbox",
      tools: {
        "claude-code": { skills: { path: ".claude/skills" } },
        codex: { skills: { path: ".agents/skills" } },
      },
    });
    writeBundleFile(
      homeDir,
      "github.com/sjquant/ghosts",
      "sandbox",
      ".agents/skills/audit/SKILL.md",
      "# audit\n",
    );
    await run(
      [
        "add",
        "--global",
        "github.com/sjquant/ghosts",
        "core",
        "--agent",
        "claude-code",
        "--agent",
        "codex",
        "--include",
        "skills/review",
      ],
      {
        homeDir,
        prompts: createPromptStub(),
      },
    );

    // When
    await expect(
      run(["add", "--global", "sjquant/ghosts", "--select-items"], {
        homeDir,
        prompts: createPromptStub({
          selectAgents,
          selectBundle,
          selectBundleItemChoices,
        }),
      }),
    ).resolves.toBe("Applied sandbox globally for codex: skills/audit");

    // Then
    expect(selectAgents).toHaveBeenCalledWith(["claude-code", "codex"]);
    expect(selectBundle).not.toHaveBeenCalled();
    expect(
      fs.readFileSync(
        path.join(homeDir, ".claude", "skills", "review", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# claude review\n");
    expect(
      fs.readFileSync(
        path.join(homeDir, ".agents", "skills", "review", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# codex review\n");
    expect(
      fs.readFileSync(
        path.join(homeDir, ".agents", "skills", "audit", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# audit\n");
    expect(
      readRegistryFile(path.join(homeDir, ".skul", "registry.json")).global!
        .desired_state,
    ).toEqual([
      {
        bundle: "core",
        source: "github.com/sjquant/ghosts",
        tools: ["claude-code", "codex"],
        items: ["skills/review"],
        protocol: "https",
      },
      {
        bundle: "sandbox",
        source: "github.com/sjquant/ghosts",
        tools: ["codex"],
        items: ["skills/audit"],
        protocol: "https",
      },
    ]);
  });

  it("replaces desired tools (not unions) when re-applying without --agent after an explicit --agent install", async () => {
    // Given: first install explicitly selects only claude-code
    const homeDir = createHomeDir();
    writeManifest(homeDir, "github.com/user/ai-vault", "team-guide", {
      name: "team-guide",
      tools: {
        "claude-code": { root_instruction: { path: "CLAUDE.md" } },
        copilot: { root_instruction: { path: "AGENTS.md" } },
      },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "team-guide",
      "CLAUDE.md",
      "# Claude guidance\n",
    );
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "team-guide",
      "AGENTS.md",
      "# Shared guidance\n",
    );
    await run(["add", "--global", "--agent", "claude-code", "team-guide"], {
      homeDir,
    });

    // desired_state stores the explicit selection: only claude-code
    const registryBefore = readRegistryFile(
      path.join(homeDir, ".skul", "registry.json"),
    );
    expect(registryBefore.global!.desired_state[0]!.tools).toEqual([
      "claude-code",
    ]);

    // When: user re-applies without --agent (auto-select all globally-capable tools)
    await run(["add", "--global", "team-guide"], { homeDir });

    // Then: desired tools is REPLACED (not unioned) with the auto-selected set.
    // The bundle supports all globally-capable tools through root-instruction translation
    // so desired_state.tools is updated to reflect the current auto-selected set rather
    // than keeping the old explicit claude-code-only selection merged in.
    const registry = readRegistryFile(
      path.join(homeDir, ".skul", "registry.json"),
    );
    expect(registry.global!.desired_state[0]!.tools).toEqual(
      expect.arrayContaining([
        "claude-code",
        "cursor",
        "opencode",
        "codex",
        "copilot",
        "kiro",
        "antigravity",
        "grok",
        "qwen",
        "cline",
        "kimi",
        "zcode",
      ]),
    );
    // Crucially, the tools list is the REPLACED set (all auto-selected), not claude-code alone
    expect(registry.global!.desired_state[0]!.tools).toHaveLength(12);
  });

  it("unions desired tools when re-applying with an explicit --agent flag", async () => {
    // Given: bundle starts with claude-code only
    const homeDir = createHomeDir();
    writeManifest(homeDir, "github.com/user/ai-vault", "team-guide", {
      name: "team-guide",
      tools: {
        "claude-code": { root_instruction: { path: "CLAUDE.md" } },
        copilot: { root_instruction: { path: "AGENTS.md" } },
      },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "team-guide",
      "CLAUDE.md",
      "# Claude guidance\n",
    );
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "team-guide",
      "AGENTS.md",
      "# Shared guidance\n",
    );
    await run(["add", "--global", "--agent", "claude-code", "team-guide"], {
      homeDir,
    });

    const registryBefore = readRegistryFile(
      path.join(homeDir, ".skul", "registry.json"),
    );
    expect(registryBefore.global!.desired_state[0]!.tools).toEqual([
      "claude-code",
    ]);

    // When: re-apply with an explicit different --agent (should union)
    await run(["add", "--global", "--agent", "copilot", "team-guide"], {
      homeDir,
    });

    // Then: both tools are now in desired_state (unioned)
    const registry = readRegistryFile(
      path.join(homeDir, ".skul", "registry.json"),
    );
    expect(registry.global!.desired_state[0]!.tools).toEqual(
      expect.arrayContaining(["claude-code", "copilot"]),
    );
  });

  it("installs newly global-capable tools without skipping them", async () => {
    // Given
    const homeDir = createHomeDir();
    writeManifest(homeDir, "github.com/user/ai-vault", "mixed-bundle", {
      name: "mixed-bundle",
      tools: {
        "claude-code": { skills: { path: ".claude/skills" } },
        kiro: { skills: { path: ".kiro/skills" } },
      },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "mixed-bundle",
      ".claude/skills/react/SKILL.md",
      "# react\n",
    );
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "mixed-bundle",
      ".kiro/skills/react/SKILL.md",
      "# react\n",
    );

    // When
    const output = await run(["add", "--global", "mixed-bundle"], { homeDir });

    // Then
    expect(output).toContain(
      "Applied mixed-bundle globally for claude-code, kiro",
    );
    expect(output).toContain("kiro");
    expect(output).not.toContain("skipped");
    expect(
      pathExists(path.join(homeDir, ".kiro", "skills", "react", "SKILL.md")),
    ).toBe(true);
  });

  it("removes a bundle that is in desired_state but not materialized", async () => {
    // Given
    const homeDir = createHomeDir();
    writeManifest(homeDir, "github.com/user/ai-vault", "react-expert", {
      name: "react-expert",
      tools: { "claude-code": { skills: { path: ".claude/skills" } } },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "react-expert",
      ".claude/skills/react/SKILL.md",
      "# react\n",
    );
    await run(["add", "--global", "react-expert"], { homeDir });
    // Reset clears materialized state but keeps desired_state
    await run(["reset", "--global"], { homeDir, prompts: createPromptStub() });

    const registryBefore = readRegistryFile(
      path.join(homeDir, ".skul", "registry.json"),
    );
    expect(registryBefore.global!.desired_state).toHaveLength(1);
    expect(registryBefore.global!.materialized_state.bundles).toEqual({});

    // When: remove from desired_state without a materialized bundle present
    const output = await run(["remove", "--global", "react-expert"], {
      homeDir,
      prompts: createPromptStub(),
    });

    // Then
    expect(output).toContain("Removed global react-expert");
    const registry = readRegistryFile(
      path.join(homeDir, ".skul", "registry.json"),
    );
    expect(registry.global).toBeUndefined();
  });
});

function createHomeDir(): string {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "skul-home-"));
  tempDirs.push(homeDir);
  return homeDir;
}

function writeManifest(
  homeDir: string,
  source: string,
  bundle: string,
  manifest: object,
): void {
  const bundleDir = path.join(
    homeDir,
    ".skul",
    "library",
    ...source.split("/"),
    bundle,
  );
  fs.mkdirSync(bundleDir, { recursive: true });
  fs.writeFileSync(
    path.join(bundleDir, "manifest.json"),
    JSON.stringify(manifest, null, 2),
  );
}

function writeBundleFile(
  homeDir: string,
  source: string | undefined,
  bundle: string,
  relativePath: string,
  content: string,
): void {
  const libraryDir = path.join(homeDir, ".skul", "library");
  const bundleDir = source
    ? path.join(libraryDir, ...source.split("/"), bundle)
    : path.join(libraryDir, bundle);
  const filePath = path.join(bundleDir, ...relativePath.split("/"));
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

function pathExists(targetPath: string): boolean {
  return fs.existsSync(targetPath);
}

function createPromptStub(overrides: Partial<PromptClient> = {}): PromptClient {
  return {
    selectBundle: async () => {
      throw new Error("selectBundle should not be called in this test");
    },
    selectBundleFromSelections: async (availableBundles) => {
      if (availableBundles.length === 0) {
        throw new Error("selectBundleFromSelections received no bundles");
      }

      return availableBundles[0]!;
    },
    selectBundleItems: async (_available, selected) => selected,
    selectBundleItemChoices: async (_available, selected) => selected,
    selectAgents: async (agents) => agents,
    resolveFileConflict: async () => ({ action: "overwrite" }),
    resolveMcpServerConflict: async () => ({ action: "use-bundle" }),
    resolveSymlinkConflict: async () => ({ action: "skip" }),
    confirmManagedFileRemoval: async () => true,
    ...overrides,
  };
}
