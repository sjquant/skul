import { Command, CommanderError } from "commander";
import {
  detectSourceProtocol,
  normalizeBundleSource,
} from "./bundle-discovery";
import {
  type BundleItemSelector,
  normalizeBundleItemSelector,
} from "./bundle-items";
import type {
  McpServerConflict,
  McpServerConflictAction,
  McpServerConflictResolution,
} from "./mcp-config";
import { parseNpmSourceSpec } from "./npm-source";
import type { RootInstructionMode } from "./registry";
import type { SourceFetchProgress } from "./source-fetch-progress";
import {
  listAcceptedToolNames,
  resolveToolName,
  type ToolName,
} from "./tool-mapping";
import { getPackageVersion } from "./version";

export type CommandName =
  | "add"
  | "list"
  | "status"
  | "check"
  | "update"
  | "shadow"
  | "sync"
  | "reset"
  | "remove"
  | "apply";

export type CliParseResult =
  | { kind: "help"; command?: CommandName }
  | { kind: "version" }
  | {
      kind: "command";
      command: "list";
      options: { json: boolean; source?: string };
    }
  | {
      kind: "command";
      command: "status";
      options: { json: boolean; global: boolean };
    }
  | {
      kind: "command";
      command: "check";
      options: { bundle?: string; json: boolean };
    }
  | {
      kind: "command";
      command: "update";
      options: {
        bundle?: string;
        dryRun: boolean;
        global: boolean;
        yes?: boolean;
      };
    }
  | {
      kind: "command";
      command: "shadow";
      options: { action: "suspend" | "refresh" };
    }
  | { kind: "command"; command: "sync"; options: Record<string, never> }
  | {
      kind: "command";
      command: "apply";
      options: { dryRun: boolean; global: boolean; yes?: boolean };
    }
  | {
      kind: "command";
      command: "reset";
      options: {
        dryRun: boolean;
        global: boolean;
        yes?: boolean;
        json: boolean;
      };
    }
  | {
      kind: "command";
      command: "add";
      options: {
        bundle?: string;
        source?: string;
        protocol: "https" | "ssh";
        agents: ToolName[];
        includeItems?: BundleItemSelector[];
        selectItems?: boolean;
        dryRun: boolean;
        ref?: string;
        inferredBundleFromSource?: true;
        global: boolean;
        disableModelInvocation?: boolean;
        rootInstructionMode?: RootInstructionMode;
        yes?: boolean;
        all?: boolean;
      };
    }
  | {
      kind: "command";
      command: "remove";
      options: {
        bundle?: string;
        source?: string;
        includeItems?: BundleItemSelector[];
        selectItems?: boolean;
        dryRun: boolean;
        inferredBundleFromSource?: true;
        global: boolean;
        yes?: boolean;
        all?: boolean;
        json: boolean;
      };
    };

export class PromptCancelledError extends Error {}

export type FileConflictResolution = { action: "overwrite" };
export type SymlinkConflictResolution = { action: "skip" | "replace" };

export interface BundleSelection {
  bundle: string;
  source?: string;
  protocol?: "https" | "ssh";
}

export interface BundleItemChoice {
  value: string;
  label: string;
  hint?: string;
}

export interface PromptClient {
  selectBundle(
    source?: string,
    requestedTools?: ToolName[],
  ): Promise<BundleSelection>;
  selectBundleFromSelections(
    availableBundles: BundleSelection[],
    source?: string,
  ): Promise<BundleSelection>;
  selectBundleItems(
    availableItems: BundleItemSelector[],
    selectedItems: BundleItemSelector[],
    purpose?: "install" | "remove",
  ): Promise<BundleItemSelector[]>;
  selectBundleItemChoices(
    availableItems: BundleItemChoice[],
    selectedItems: string[],
    purpose?: "install" | "remove",
  ): Promise<string[]>;
  selectAgents(availableAgents: ToolName[]): Promise<ToolName[]>;
  resolveFileConflict(conflictPath: string): Promise<FileConflictResolution>;
  resolveMcpServerConflict(
    conflict: McpServerConflict,
  ): Promise<McpServerConflictResolution>;
  resolveSymlinkConflict(
    conflictPath: string,
    target: string,
  ): Promise<SymlinkConflictResolution>;
  confirmManagedFileRemoval(
    conflictPath: string,
    operation: "reset" | "replace" | "remove",
  ): Promise<boolean>;
}

const COMMANDS: CommandName[] = [
  "add",
  "list",
  "status",
  "check",
  "update",
  "shadow",
  "sync",
  "reset",
  "remove",
  "apply",
];
const PROGRAM_HELP_DETAILS = [
  "",
  "Root instructions:",
  "  Each tool uses its native AGENTS.md, CLAUDE.md, or QWEN.md path; --global uses user-scope paths. See https://skul.solaqua.dev/docs/tools.",
  "  Untracked root instructions are composed locally and hidden through .git/info/exclude.",
  "  Tracked root instructions are rendered from HEAD plus Skul overlay content and marked skip-worktree.",
  "",
  "Safety and recovery:",
  "  Use 'skul sync' for fast-forward pulls. For manual git updates, run 'skul shadow --suspend' before and 'skul shadow --refresh' after, as long as the root instruction file is still tracked.",
  "  Shadow refresh refuses staged changes, unstaged edits, unmerged files, incompatible index flags, and manual edits to the current shadow render.",
  "  'skul status' reports tracked shadow health; manual edits to shadowed root instruction files are a current limitation.",
].join("\n");
const ADD_HELP_DETAILS = [
  "",
  "Root instruction targets:",
  "  Bundles may contribute root instruction files alongside skills/ and commands/ content.",
  "  If the target root instruction file is already tracked, Skul creates a tracked shadow instead of leaving a visible git diff.",
  "  Use --root-instruction-mode replace to explicitly replace existing root instruction content; append is the default.",
].join("\n");
const SHADOW_HELP_DETAILS = [
  "",
  "Lifecycle:",
  "  --suspend restores tracked files from HEAD and clears skip-worktree.",
  "  --refresh rebuilds the effective shadow from the latest HEAD plus Skul overlay content and re-enables skip-worktree.",
  "  The manual suspend/refresh flow only works when the shadowed file is still tracked after the Git update.",
  "  Refresh refuses staged changes, unstaged edits, unmerged files, incompatible index flags, and manual edits to the current shadow render.",
  "",
  "Examples:",
  "  skul shadow --suspend",
  "  git pull --ff-only",
  "  skul shadow --refresh",
].join("\n");
const SYNC_HELP_DETAILS = [
  "",
  "Lifecycle:",
  "  Typical workflow: skul shadow --suspend -> git pull --ff-only -> skul shadow --refresh",
  "  Prefer this in headless automation so tracked root instruction shadows are suspended and restored in one step.",
  "  If git pull fails, Skul attempts to restore the prior shadow state before returning the error.",
  "  If upstream stops tracking a shadowed root instruction, sync retires the shadow and removes its local state.",
].join("\n");
let clackPromptsModulePromise:
  | Promise<typeof import("@clack/prompts")>
  | undefined;
// Commander is loaded in CommonJS mode for the CLI entrypoint, so use a tiny
// dynamic-import bridge for the ESM-only @clack/prompts package.
const loadEsmModule = new Function(
  "specifier",
  "return import(specifier);",
) as (specifier: string) => Promise<unknown>;

/**
 * Returns true if the CLI should run in headless (non-interactive) mode.
 * Detected via the SKUL_NO_TUI environment variable.
 */
export function isHeadlessMode(): boolean {
  return (
    process.env["SKUL_NO_TUI"] === "1" || process.env["SKUL_NO_TUI"] === "true"
  );
}

/** Creates the terminal progress reporter used while fetching remote sources. */
export async function createSourceFetchProgress(): Promise<
  SourceFetchProgress | undefined
> {
  if (isHeadlessMode() || process.stderr.isTTY !== true) {
    return undefined;
  }

  const { spinner } = await loadClackPromptsModule();
  const sourceSpinner = spinner({
    indicator: "dots",
    output: process.stderr,
  });
  let activeFetches = 0;

  return {
    start: (message) => {
      if (activeFetches === 0) {
        sourceSpinner.start(message);
      } else {
        sourceSpinner.message(message);
      }
      activeFetches += 1;
    },
    message: (message) => sourceSpinner.message(message),
    stop: (message) => {
      activeFetches = Math.max(0, activeFetches - 1);
      if (activeFetches === 0) {
        sourceSpinner.stop(message);
      }
    },
  };
}

/**
 * Creates a prompt client that throws immediately instead of opening interactive
 * prompts. Use this when SKUL_NO_TUI is set so agents never block waiting for input.
 */
export function createHeadlessPromptClient(): PromptClient {
  return {
    async selectBundle(source?: string): Promise<BundleSelection> {
      const hint = source ? `skul add ${source} <bundle>` : "skul add <bundle>";
      throw new Error(
        `Bundle name is required in headless mode.\nHint: run '${hint}' to specify the bundle explicitly`,
      );
    },
    async selectBundleFromSelections(
      _availableBundles: BundleSelection[],
      source?: string,
    ): Promise<BundleSelection> {
      const hint = source
        ? `skul remove ${source} <bundle>`
        : "skul remove <bundle>";
      throw new Error(
        `Bundle name is required in headless mode.\nHint: run '${hint}' to specify the bundle explicitly`,
      );
    },
    async selectBundleItems(): Promise<BundleItemSelector[]> {
      throw new Error(
        "Bundle item selection requires an interactive terminal.\nHint: rerun with --include <item> instead of --select-items",
      );
    },
    async selectBundleItemChoices(): Promise<string[]> {
      throw new Error(
        "Bundle item selection requires an interactive terminal.\nHint: rerun with --include <item> instead of --select-items",
      );
    },
    async selectAgents(availableAgents: ToolName[]): Promise<ToolName[]> {
      throw new Error(
        `Agent selection is required in headless mode.\nHint: run 'skul add --agent <name>' to specify agents explicitly. Available: ${availableAgents.join(", ")}`,
      );
    },
    async resolveSymlinkConflict(conflictPath, target) {
      throw new Error(
        `Symlink conflict: ${conflictPath} -> ${target} (headless mode)\nHint: run interactively to skip it or replace the link with a Skul-managed copy. --yes does not replace symlinks.`,
      );
    },
    async resolveFileConflict(
      conflictPath: string,
    ): Promise<FileConflictResolution> {
      throw new Error(
        `Conflict on ${conflictPath}: file already exists (headless mode)\nHint: run interactively to confirm overwrite`,
      );
    },
    async resolveMcpServerConflict(
      conflict: McpServerConflict,
    ): Promise<McpServerConflictResolution> {
      const hint =
        conflict.canUseBundle === false
          ? "keep the existing server"
          : "keep the existing server or use the bundle's";
      throw new Error(
        `MCP server "${conflict.serverName}" is already declared in ${conflict.configPath} (headless mode)\nHint: run interactively to ${hint}`,
      );
    },
    async confirmManagedFileRemoval(
      conflictPath: string,
      operation: "reset" | "replace" | "remove",
    ): Promise<boolean> {
      throw new Error(
        `Modified managed file blocks ${operation} in headless mode: ${conflictPath}\nHint: run 'skul status' to inspect managed files, or run the command interactively to confirm`,
      );
    },
  };
}

/** Creates the interactive prompt client used by the terminal UI. */
export function createPromptClient(
  availableBundles: string[] = [],
): PromptClient {
  const bundleSelections = availableBundles.map((bundle) => ({ bundle }));
  return createPromptClientForSelections(bundleSelections);
}

/** Creates an interactive prompt client from richer bundle selection metadata. */
export function createPromptClientForSelections(
  availableBundles: BundleSelection[],
  loadPrompts: () => Promise<
    typeof import("@clack/prompts")
  > = loadClackPromptsModule,
): PromptClient {
  return {
    async selectBundle(source?: string): Promise<BundleSelection> {
      if (availableBundles.length === 0) {
        throw new Error(
          source
            ? `No bundles cached for ${source}. Run 'skul add ${source} <bundle>' to fetch one first`
            : "No bundles cached. Run 'skul add <source> <bundle>' to fetch one first",
        );
      }

      const { isCancel, select } = await loadPrompts();
      const choice = await select({
        message: source ? `Select a bundle from ${source}` : "Select a bundle",
        options: availableBundles.map((bundle) => ({
          value: bundle,
          label: formatBundleSelectionLabel(bundle, availableBundles),
        })),
      });

      if (isCancel(choice)) {
        throw new PromptCancelledError(
          "Interactive bundle selection was cancelled",
        );
      }

      return choice;
    },
    async selectBundleFromSelections(
      availableSelections: BundleSelection[],
      source?: string,
    ): Promise<BundleSelection> {
      return createPromptClientForSelections(
        availableSelections,
        loadPrompts,
      ).selectBundle(source);
    },
    async selectBundleItems(
      availableItems: BundleItemSelector[],
      selectedItems: BundleItemSelector[],
      purpose: "install" | "remove" = "install",
    ): Promise<BundleItemSelector[]> {
      return promptForBundleItemChoices(
        availableItems.map((item) => ({ value: item, label: item })),
        selectedItems,
        purpose,
        loadPrompts,
      );
    },
    async selectBundleItemChoices(
      availableItems: BundleItemChoice[],
      selectedItems: string[],
      purpose: "install" | "remove" = "install",
    ): Promise<string[]> {
      return promptForBundleItemChoices(
        availableItems,
        selectedItems,
        purpose,
        loadPrompts,
      );
    },
    async selectAgents(availableAgents: ToolName[]): Promise<ToolName[]> {
      if (availableAgents.length === 0) {
        throw new Error("This bundle has no available agents");
      }

      const { isCancel, multiselect } = await loadPrompts();
      const selected = await multiselect<ToolName>({
        message:
          "Choose agents to install for (Space toggles choices; Enter confirms)",
        options: availableAgents.map((agent) => ({
          value: agent,
          label: agent,
        })),
        required: true,
      });

      if (isCancel(selected)) {
        throw new PromptCancelledError("Agent selection was cancelled");
      }

      return selected;
    },
    async resolveSymlinkConflict(conflictPath, target) {
      const { isCancel, select } = await loadPrompts();
      const action = await select<"skip" | "replace" | "cancel">({
        message: `${conflictPath} is a symlink → ${target}`,
        initialValue: "skip",
        options: [
          { value: "skip", label: "Skip", hint: "keep the existing link" },
          {
            value: "replace",
            label: "Manage with Skul",
            hint: "replace only the link; leave its target untouched",
          },
          { value: "cancel", label: "Cancel" },
        ],
      });
      if (isCancel(action) || action === "cancel") {
        throw new PromptCancelledError(
          `Symlink conflict cancelled: ${conflictPath}`,
        );
      }
      return { action };
    },
    async resolveFileConflict(
      conflictPath: string,
    ): Promise<FileConflictResolution> {
      const { isCancel, confirm } = await loadPrompts();

      const shouldOverwrite = await confirm({
        message: `${conflictPath} already exists — overwrite it?`,
      });

      if (isCancel(shouldOverwrite)) {
        throw new PromptCancelledError(
          `File conflict cancelled: ${conflictPath}`,
        );
      }
      if (!shouldOverwrite) {
        throw new Error(
          `Conflict not resolved: ${conflictPath} already exists`,
        );
      }

      return { action: "overwrite" };
    },
    async resolveMcpServerConflict(
      conflict: McpServerConflict,
    ): Promise<McpServerConflictResolution> {
      const { isCancel, select } = await loadPrompts();
      const action = await select<McpServerConflictAction | "cancel">({
        message: `MCP server "${conflict.serverName}" is already declared in ${conflict.configPath}`,
        options: [
          {
            value: "keep-existing",
            label: "Keep existing",
            hint: "leave the existing server untouched",
          },
          ...(conflict.canUseBundle === false
            ? []
            : [
                {
                  value: "use-bundle" as const,
                  label: "Use bundle's",
                  hint: "replace it; removing the bundle restores the existing server",
                },
              ]),
          { value: "cancel", label: "Cancel" },
        ],
      });

      if (isCancel(action) || action === "cancel") {
        throw new PromptCancelledError(
          `MCP server conflict cancelled: ${conflict.serverName}`,
        );
      }

      return { action };
    },
    async confirmManagedFileRemoval(
      conflictPath: string,
      operation: "reset" | "replace" | "remove",
    ): Promise<boolean> {
      const { confirm, isCancel } = await loadPrompts();
      const message =
        operation === "replace"
          ? `Managed file was modified and must be removed before replacement: ${conflictPath}`
          : operation === "remove"
            ? `Managed file was modified and must be removed during bundle removal: ${conflictPath}`
            : `Managed file was modified and must be removed during reset: ${conflictPath}`;
      const confirmed = await confirm({
        message,
        initialValue: false,
      });

      if (isCancel(confirmed)) {
        throw new PromptCancelledError(
          "Managed file removal confirmation was cancelled",
        );
      }

      return confirmed;
    },
  };
}

async function promptForBundleItemChoices(
  availableItems: BundleItemChoice[],
  selectedItems: string[],
  purpose: "install" | "remove",
  loadPrompts: () => Promise<typeof import("@clack/prompts")>,
): Promise<string[]> {
  if (availableItems.length === 0) {
    throw new Error("This bundle has no selectable items");
  }

  const { isCancel, multiselect } = await loadPrompts();
  const choice = await multiselect({
    message: `Choose bundle items to ${purpose} (Space toggles choices; Enter confirms)`,
    options: availableItems,
    initialValues: selectedItems,
    required: true,
  });

  if (isCancel(choice)) {
    throw new PromptCancelledError(
      "Interactive bundle item selection was cancelled",
    );
  }

  return choice;
}

function loadClackPromptsModule(): Promise<typeof import("@clack/prompts")> {
  clackPromptsModulePromise ??= loadEsmModule("@clack/prompts") as Promise<
    typeof import("@clack/prompts")
  >;
  return clackPromptsModulePromise;
}

/** Renders CLI help text for either the full program or one subcommand. */
export function createHelpText(command?: CommandName): string {
  const output: string[] = [];
  const program = createProgram({
    selectBundle: async () => ({ bundle: "" }),
    selectBundleFromSelections: async (availableBundles) =>
      availableBundles[0] ?? { bundle: "" },
    selectBundleItems: async () => [],
    selectBundleItemChoices: async () => [],
    selectAgents: async (agents) => agents,
    resolveFileConflict: async () => ({ action: "overwrite" }),
    resolveMcpServerConflict: async () => ({ action: "use-bundle" }),
    resolveSymlinkConflict: async () => ({ action: "skip" }),
    confirmManagedFileRemoval: async () => true,
  });
  const writeOutput = (chunk: string) => {
    output.push(chunk);
  };
  program.configureOutput({
    writeOut: writeOutput,
    writeErr: writeOutput,
  });

  if (command) {
    const subcommand = program.commands.find((c) => c.name() === command);
    if (subcommand) {
      subcommand.configureOutput({
        writeOut: writeOutput,
        writeErr: writeOutput,
      });
      subcommand.outputHelp();
      return output.join("");
    }
  }

  program.outputHelp();
  return output.join("");
}

/** Parses CLI arguments into a normalized command payload. */
export async function parseCliArgs(
  argv: string[],
  prompts: PromptClient = createPromptClient(),
): Promise<CliParseResult> {
  const [rawCommand] = argv;
  const command = rawCommand;

  if (
    !command ||
    command === "help" ||
    command === "-h" ||
    command === "--help"
  ) {
    return { kind: "help" };
  }

  if (command === "-v" || command === "--version") {
    return { kind: "version" };
  }

  if (!COMMANDS.includes(command as CommandName)) {
    const suggestion = findClosestCommand(command, COMMANDS);
    const hint = suggestion ? `, did you mean "${suggestion}"?` : "";
    throw new Error(`Unknown command: "${command}"${hint}`);
  }

  const normalizedArgv =
    rawCommand && rawCommand !== command ? [command, ...argv.slice(1)] : argv;
  const restArgs = normalizedArgv.slice(1);
  if (restArgs.includes("--help") || restArgs.includes("-h")) {
    return { kind: "help", command: command as CommandName };
  }

  const context: { result?: CliParseResult } = {};
  const program = createProgram(prompts, context);

  try {
    await program.parseAsync(normalizedArgv, { from: "user" });
  } catch (error) {
    throw normalizeParseError(error, command);
  }

  return context.result ?? { kind: "help" };
}

function collectToolOption(value: string, previous: ToolName[]): ToolName[] {
  const toolName = resolveToolName(value);
  if (!toolName) {
    throw new Error(
      `Unknown tool: ${value}\nValid tools: ${listAcceptedToolNames().sort().join(", ")}`,
    );
  }

  if (previous.includes(toolName)) {
    return previous;
  }

  return [...previous, toolName];
}

function collectBundleItemOption(
  value: string,
  previous: BundleItemSelector[],
): BundleItemSelector[] {
  const normalized = normalizeBundleItemSelector(value);

  if (previous.includes(normalized)) {
    return previous;
  }

  return [...previous, normalized];
}

function normalizeRefSelector(value: string): string {
  const normalizedValue = value.trim();

  if (normalizedValue.length === 0) {
    throw new Error("Ref selector must be a non-empty string");
  }

  return normalizedValue;
}

function resolveRequestedRefSelector(options: {
  ref?: string;
}): string | undefined {
  if (options.ref !== undefined) {
    return normalizeRefSelector(options.ref);
  }

  return undefined;
}

function createProgram(
  prompts: PromptClient,
  context: { result?: CliParseResult } = {},
): Command {
  const program = new Command();

  program
    .name("skul")
    .description(
      "Apply shared AI skills, subagents, instructions, and MCP servers to your coding tools, kept out of Git\n\nEnv vars:\n  SKUL_NO_TUI=1   Turn off prompts; commands that need an answer fail instead",
    )
    .version(getPackageVersion(), "-v, --version", "display version")
    .addHelpText("after", PROGRAM_HELP_DETAILS)
    .helpCommand(false)
    .configureOutput({
      writeOut: () => undefined,
      writeErr: () => undefined,
    })
    .exitOverride();

  program
    .command("add")
    .description(
      "Add a bundle to the active set and materialize its files or root instructions",
    )
    .argument(
      "[source]",
      "Bundle source (e.g. github.com/user/repo or npm:@scope/package)",
    )
    .argument("[bundle]", "Bundle name")
    .option(
      "-a, --agent <name>",
      "Select a specific tool to materialize (repeatable)",
      collectToolOption,
      [] as ToolName[],
    )
    .option(
      "--ref <selector>",
      "Track a specific branch, tag, or commit instead of remote HEAD (npm: a version or dist-tag)",
    )
    .option(
      "--include <item>",
      "Install only a bundle item such as skills/name, agents/name, commands/name, or root-instruction (repeatable)",
      collectBundleItemOption,
      [] as BundleItemSelector[],
    )
    .option(
      "--select-items",
      "Choose bundle items interactively before installing",
    )
    .option("--all", "Install every bundle from the source")
    .option(
      "-n, --dry-run",
      "Preview what would be written without making any changes",
    )
    .option("-s, --ssh", "Clone the bundle source using SSH instead of HTTPS")
    .option("-g, --global", "Install to global tool config under ~/")
    .option("-y, --yes", "Install without interactive confirmation prompts")
    .option(
      "--disable-model-invocation",
      "Force disable-model-invocation on all skills even when the skill does not set it",
    )
    .option(
      "--root-instruction-mode <mode>",
      "Compose root instructions by appending (default) or replacing existing content",
    )
    .addHelpText("after", ADD_HELP_DETAILS)
    .action(
      async (
        sourceArgument: string | undefined,
        bundle: string | undefined,
        opts: {
          agent: ToolName[];
          ref?: string;
          include: BundleItemSelector[];
          selectItems?: boolean;
          all?: boolean;
          dryRun?: boolean;
          ssh?: boolean;
          global?: boolean;
          yes?: boolean;
          disableModelInvocation?: boolean;
          rootInstructionMode?: RootInstructionMode;
        },
      ) => {
        const agents = opts.agent;
        const includeItems = opts.include;
        const selectItems = opts.selectItems ?? false;
        const all = opts.all ?? false;
        const dryRun = opts.dryRun ?? false;
        const global = opts.global ?? false;
        const yes = opts.yes ?? false;
        const disableModelInvocation = opts.disableModelInvocation ?? false;
        const rootInstructionMode = opts.rootInstructionMode;
        if (
          rootInstructionMode !== undefined &&
          rootInstructionMode !== "append" &&
          rootInstructionMode !== "replace"
        ) {
          throw new Error(
            '--root-instruction-mode must be "append" or "replace"',
          );
        }
        const npmSourceSpec =
          sourceArgument !== undefined
            ? parseNpmSourceSpec(sourceArgument.trim())
            : undefined;
        if (npmSourceSpec?.ref !== undefined && opts.ref !== undefined) {
          throw new Error(
            "An npm source version and --ref cannot be used together\nHint: use either 'npm:<name>@<version>' or '--ref <version>'",
          );
        }
        const source = npmSourceSpec?.source ?? sourceArgument;
        const ref = resolveRequestedRefSelector({
          ref: npmSourceSpec?.ref ?? opts.ref,
        });

        if (all) {
          if (!source) {
            throw new Error(
              "Command add --all requires a source\nHint: run 'skul add <source> --all' to install every bundle from that source",
            );
          }

          if (bundle) {
            throw new Error(
              "Command add --all does not accept a bundle name\nHint: run 'skul add <source> --all' to install every bundle from that source",
            );
          }

          if (selectItems) {
            throw new Error(
              "--all and --select-items cannot be used together\nHint: use 'skul add <source> --select-items' to choose items across bundles",
            );
          }

          if (includeItems.length > 0) {
            throw new Error(
              "--all and --include cannot be used together\nHint: omit --all to install selected bundle items",
            );
          }

          const detectedProtocol = opts.ssh
            ? "ssh"
            : detectSourceProtocol(source);
          context.result = {
            kind: "command",
            command: "add",
            options: {
              source: normalizeBundleSource(source),
              protocol: detectedProtocol,
              agents,
              dryRun,
              ...(ref !== undefined ? { ref } : {}),
              global,
              ...(yes ? { yes } : {}),
              ...(disableModelInvocation ? { disableModelInvocation } : {}),
              ...(rootInstructionMode !== undefined
                ? { rootInstructionMode }
                : {}),
              all: true,
            },
          };
          return;
        }

        if (!source && !bundle) {
          throw new Error(
            "Command add requires a source or bundle name\nHint: run 'skul add <source>' to select a bundle from that source, or 'skul add <bundle>' for a cached unique bundle",
          );
        }

        if (selectItems && disableModelInvocation) {
          throw new Error(
            "--select-items and --disable-model-invocation cannot be used together\nHint: skills not selected in the prompt would remain on disk without the flag, leaving the installation inconsistent",
          );
        }

        if (source && !bundle) {
          // If the single argument looks like a git source (host/owner/repo), treat the
          // repo slug as the bundle name so `skul add github.com/user/react-bundle` works.
          try {
            const detectedProtocol = opts.ssh
              ? "ssh"
              : detectSourceProtocol(source);
            const normalizedSource = normalizeBundleSource(source);
            const repoSlug = normalizedSource.split("/").at(-1)!;
            context.result = {
              kind: "command",
              command: "add",
              options: {
                source: normalizedSource,
                bundle: repoSlug,
                protocol: detectedProtocol,
                agents,
                ...(includeItems.length > 0 ? { includeItems } : {}),
                ...(selectItems ? { selectItems } : {}),
                dryRun,
                ...(ref !== undefined ? { ref } : {}),
                inferredBundleFromSource: true,
                global,
                ...(yes ? { yes } : {}),
                ...(disableModelInvocation ? { disableModelInvocation } : {}),
                ...(rootInstructionMode !== undefined
                  ? { rootInstructionMode }
                  : {}),
              },
            };
          } catch {
            // Not a valid source — treat as a plain bundle name.
            context.result = {
              kind: "command",
              command: "add",
              options: {
                bundle: source,
                protocol: "https",
                agents,
                ...(includeItems.length > 0 ? { includeItems } : {}),
                ...(selectItems ? { selectItems } : {}),
                dryRun,
                ...(ref !== undefined ? { ref } : {}),
                global,
                ...(yes ? { yes } : {}),
                ...(disableModelInvocation ? { disableModelInvocation } : {}),
                ...(rootInstructionMode !== undefined
                  ? { rootInstructionMode }
                  : {}),
              },
            };
          }
          return;
        }

        const explicitSource = source!;
        const detectedProtocol = opts.ssh
          ? "ssh"
          : detectSourceProtocol(explicitSource);
        const normalizedSource = normalizeBundleSource(explicitSource);

        context.result = {
          kind: "command",
          command: "add",
          options: {
            source: normalizedSource,
            bundle: bundle!,
            protocol: detectedProtocol,
            agents,
            ...(includeItems.length > 0 ? { includeItems } : {}),
            ...(selectItems ? { selectItems } : {}),
            dryRun,
            ...(ref !== undefined ? { ref } : {}),
            global,
            ...(yes ? { yes } : {}),
            ...(disableModelInvocation ? { disableModelInvocation } : {}),
            ...(rootInstructionMode !== undefined
              ? { rootInstructionMode }
              : {}),
          },
        };
      },
    );

  program
    .command("list")
    .description("List available bundles in the local library")
    .option("-j, --json", "Output as JSON (for scripting and agent use)")
    .option("-s, --source <source>", "Filter results to a single cached source")
    .action((opts: { json?: boolean; source?: string }) => {
      context.result = {
        kind: "command",
        command: "list",
        options: {
          json: opts.json ?? false,
          ...(opts.source !== undefined
            ? { source: normalizeBundleSource(opts.source) }
            : {}),
        },
      };
    });

  program
    .command("status")
    .description(
      "Show desired state, current worktree materialization, and tracked root-instruction shadow health",
    )
    .option("-j, --json", "Output as JSON (for scripting and agent use)")
    .option("-g, --global", "Show global tool config state")
    .action((opts: { json?: boolean; global?: boolean }) => {
      context.result = {
        kind: "command",
        command: "status",
        options: { json: opts.json ?? false, global: opts.global ?? false },
      };
    });

  program
    .command("check")
    .description("Check remote-backed bundles for upstream updates")
    .argument("[bundle]", "Bundle name to check")
    .option("-j, --json", "Output as JSON (for scripting and agent use)")
    .action((bundle: string | undefined, opts: { json?: boolean }) => {
      context.result = {
        kind: "command",
        command: "check",
        options: {
          ...(bundle !== undefined ? { bundle } : {}),
          json: opts.json ?? false,
        },
      };
    });

  program
    .command("update")
    .description("Update remote-backed bundles to the latest upstream revision")
    .option("-g, --global", "Update globally installed bundles")
    .argument("[bundle]", "Bundle name to update")
    .option(
      "-n, --dry-run",
      "Preview what would be updated without making any changes",
    )
    .option("-y, --yes", "Run without interactive confirmation prompts")
    .action(
      (
        bundle: string | undefined,
        opts: { dryRun?: boolean; global?: boolean; yes?: boolean },
      ) => {
        context.result = {
          kind: "command",
          command: "update",
          options: {
            global: opts.global ?? false,
            ...(bundle !== undefined ? { bundle } : {}),
            dryRun: opts.dryRun ?? false,
            ...(opts.yes ? { yes: true } : {}),
          },
        };
      },
    );

  const shadowCommand = program
    .command("shadow")
    .description("Suspend or refresh shadows of tracked managed files")
    .option(
      "--suspend",
      "Restore tracked managed files from HEAD and clear skip-worktree",
    )
    .option(
      "--refresh",
      "Rebuild tracked shadows from HEAD and re-enable skip-worktree",
    )
    .addHelpText("after", SHADOW_HELP_DETAILS)
    .action((opts: { suspend?: boolean; refresh?: boolean }) => {
      if (opts.suspend === opts.refresh) {
        throw new Error(
          "Command shadow requires exactly one of --suspend or --refresh",
        );
      }

      context.result = {
        kind: "command",
        command: "shadow",
        options: { action: opts.suspend ? "suspend" : "refresh" },
      };
    });

  const syncCommand = program
    .command("sync")
    .description(
      "Safely pull git updates around tracked root instruction shadows",
    )
    .addHelpText("after", SYNC_HELP_DETAILS)
    .action(() => {
      context.result = { kind: "command", command: "sync", options: {} };
    });

  program
    .command("apply")
    .description(
      "Materialize all desired-state bundles into the current worktree",
    )
    .option(
      "-n, --dry-run",
      "Preview what would be written without making any changes",
    )
    .option("-g, --global", "Apply global desired-state bundles")
    .option("-y, --yes", "Run without interactive confirmation prompts")
    .action((opts: { dryRun?: boolean; global?: boolean; yes?: boolean }) => {
      context.result = {
        kind: "command",
        command: "apply",
        options: {
          dryRun: opts.dryRun ?? false,
          global: opts.global ?? false,
          ...(opts.yes ? { yes: true } : {}),
        },
      };
    });

  program
    .command("reset")
    .description(
      "Remove all Skul-managed files and restore tracked root instructions in the current worktree",
    )
    .option(
      "-n, --dry-run",
      "Preview what would be deleted without removing any files",
    )
    .option("-j, --json", "Output as JSON (for scripting and agent use)")
    .option("-g, --global", "Reset globally managed tool config")
    .option("-y, --yes", "Run without interactive confirmation prompts")
    .action(
      (opts: {
        dryRun?: boolean;
        global?: boolean;
        yes?: boolean;
        json?: boolean;
      }) => {
        context.result = {
          kind: "command",
          command: "reset",
          options: {
            dryRun: opts.dryRun ?? false,
            global: opts.global ?? false,
            ...(opts.yes ? { yes: true } : {}),
            json: opts.json ?? false,
          },
        };
      },
    );

  program
    .command("remove")
    .description(
      "Remove a bundle from the active set and recompose or restore any root instructions it owns",
    )
    .argument("[source]", "Bundle source (e.g. github.com/user/repo)")
    .argument("[bundle]", "Bundle name to remove")
    .option(
      "--include <item>",
      "Remove only a bundle item such as skills/name, agents/name, commands/name, or root-instruction (repeatable)",
      collectBundleItemOption,
      [] as BundleItemSelector[],
    )
    .option(
      "--select-items",
      "Choose bundle items interactively before removing",
    )
    .option("--all", "Remove every active bundle")
    .option(
      "-n, --dry-run",
      "Preview what would be deleted without removing any files",
    )
    .option("-j, --json", "Output as JSON (for scripting and agent use)")
    .option("-g, --global", "Remove from globally managed tool config")
    .option("-y, --yes", "Run without interactive confirmation prompts")
    .action(
      (
        source: string | undefined,
        bundle: string | undefined,
        opts: {
          include: BundleItemSelector[];
          selectItems?: boolean;
          all?: boolean;
          dryRun?: boolean;
          global?: boolean;
          yes?: boolean;
          json?: boolean;
        },
      ) => {
        const includeItems = opts.include;
        const selectItems = opts.selectItems ?? false;
        const all = opts.all ?? false;
        const dryRun = opts.dryRun ?? false;
        const global = opts.global ?? false;
        const json = opts.json ?? false;

        if (all) {
          if (bundle) {
            throw new Error(
              "Command remove --all does not accept a bundle name\nHint: run 'skul remove --all' or 'skul remove <source> --all'",
            );
          }

          if (selectItems || includeItems.length > 0) {
            throw new Error(
              "--all cannot be combined with item selection flags\nHint: omit --all to remove selected bundle items",
            );
          }

          context.result = {
            kind: "command",
            command: "remove",
            options: {
              ...(source !== undefined
                ? { source: normalizeBundleSource(source) }
                : {}),
              dryRun,
              global,
              ...(opts.yes ? { yes: true } : {}),
              json,
              all: true,
            },
          };
          return;
        }

        if (!source && !bundle) {
          if (selectItems || includeItems.length > 0) {
            context.result = {
              kind: "command",
              command: "remove",
              options: {
                ...(includeItems.length > 0 ? { includeItems } : {}),
                ...(selectItems ? { selectItems } : {}),
                dryRun,
                global,
                ...(opts.yes ? { yes: true } : {}),
                json,
              },
            };
            return;
          }

          throw new Error(
            "Command remove requires a source or bundle name\nHint: run 'skul remove <source>' to select a bundle from that source, or 'skul remove <bundle>' for an active bundle",
          );
        }

        if (source && !bundle) {
          try {
            const normalizedSource = normalizeBundleSource(source);
            const repoSlug = normalizedSource.split("/").at(-1)!;
            context.result = {
              kind: "command",
              command: "remove",
              options: {
                source: normalizedSource,
                bundle: repoSlug,
                ...(includeItems.length > 0 ? { includeItems } : {}),
                ...(selectItems ? { selectItems } : {}),
                dryRun,
                inferredBundleFromSource: true,
                global,
                ...(opts.yes ? { yes: true } : {}),
                json,
              },
            };
          } catch {
            context.result = {
              kind: "command",
              command: "remove",
              options: {
                bundle: source,
                ...(includeItems.length > 0 ? { includeItems } : {}),
                ...(selectItems ? { selectItems } : {}),
                dryRun,
                global,
                ...(opts.yes ? { yes: true } : {}),
                json,
              },
            };
          }
          return;
        }

        context.result = {
          kind: "command",
          command: "remove",
          options: {
            source: normalizeBundleSource(source!),
            bundle: bundle!,
            ...(includeItems.length > 0 ? { includeItems } : {}),
            ...(selectItems ? { selectItems } : {}),
            dryRun,
            global,
            ...(opts.yes ? { yes: true } : {}),
            json,
          },
        };
      },
    );

  return program;
}

function normalizeParseError(error: unknown, command: string): Error {
  if (!(error instanceof CommanderError)) {
    return error instanceof Error ? error : new Error(String(error));
  }

  if (error.code === "commander.excessArguments") {
    if (command === "add") {
      return new Error("Command add accepts at most 2 positional arguments");
    }

    if (command === "remove") {
      return new Error("Command remove accepts at most 2 positional arguments");
    }

    if (command === "check" || command === "update") {
      return new Error(
        `Command ${command} accepts at most 1 positional argument`,
      );
    }

    return new Error(`Command ${command} does not accept positional arguments`);
  }

  return new Error(error.message.replace(/^error: /, ""));
}

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, (_, i) =>
    Array.from({ length: n + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)),
  );
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i]![j] =
        a[i - 1] === b[j - 1]
          ? dp[i - 1]![j - 1]!
          : 1 + Math.min(dp[i - 1]![j]!, dp[i]![j - 1]!, dp[i - 1]![j - 1]!);
    }
  }
  return dp[m]![n]!;
}

function findClosestCommand(
  input: string,
  commands: readonly string[],
): string | undefined {
  const MAX_DISTANCE = 3;
  let best: string | undefined;
  let bestDistance = Infinity;
  for (const cmd of commands) {
    const d = levenshtein(input, cmd);
    if (d < bestDistance) {
      bestDistance = d;
      best = cmd;
    }
  }
  return bestDistance <= MAX_DISTANCE ? best : undefined;
}

function formatBundleSelectionLabel(
  selection: BundleSelection,
  availableBundles: BundleSelection[],
): string {
  const hasDuplicateBundleName = availableBundles.some(
    (bundle) =>
      bundle.bundle === selection.bundle && bundle.source !== selection.source,
  );

  if (hasDuplicateBundleName && selection.source) {
    return `${selection.bundle} (${selection.source})`;
  }

  return selection.bundle;
}
