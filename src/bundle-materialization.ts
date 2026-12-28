import fs from "node:fs";
import path from "node:path";
import type { ResolvedBundleItemRef } from "./bundle-item-refs";
import {
  type BundleItemSelector,
  isMcpItemSelected,
  isRootInstructionItemSelected,
  stripKnownBundleItemExtension,
} from "./bundle-items";
import type { BundleManifest } from "./bundle-manifest";
import {
  isSafePathSegment,
  toTranslationToolName,
  translateAgent,
  translateCommand,
  translateRootInstruction,
  translateSkill,
} from "./bundle-translation";
import type {
  FileConflictResolution,
  PromptClient,
  SymlinkConflictResolution,
} from "./cli";
import { findSymlinkInPath, pathDepth, writeFileAtomic } from "./fs-utils";
import {
  type McpServer,
  mergeMcpConfigDocument,
  readBundleMcpServers,
  resolveMcpPluginPaths,
  supportsMcpConfig,
} from "./mcp-config";
import type { RootInstructionMode } from "./registry";
import { collectComposedRootInstructionContents } from "./root-instruction-content";
import {
  composeRootInstructionContent,
  wrapRootInstructionBundleContent,
  wrapSkulManagedInstructionContent,
} from "./root-instruction-render";
import {
  getToolDefinition,
  PROJECT_TOOL_MATERIALIZATION_LAYOUT,
  type ToolMaterializationLayout,
  type ToolName,
  type ToolTargetName,
} from "./tool-mapping";

export interface MaterializeBundleResult {
  /** MCP configuration files this materialization brought into existence. */
  createdMcpFiles: string[];
  /** Parent directories created for those MCP configuration files. */
  createdMcpDirectories: string[];
  byTool: Partial<
    Record<
      ToolName,
      {
        /** Repo-relative files this tool now manages, and removal deletes. */
        files: string[];
        /**
         * The subset of `files` whose content Skul does not solely own, because
         * another bundle or the user may write into the same document.
         *
         * A caller that fingerprints managed files to detect tampering must skip
         * these: a second bundle adding its own servers to a shared MCP
         * configuration is legitimate, and a fingerprint would read it as
         * damage and refuse a removal that only subtracts this bundle's servers.
         */
        sharedFiles: string[];
        directories: string[];
        /** MCP server names now owned in each shared configuration file. */
        mcpServers: Record<string, string[]>;
      }
    >
  >;
}

/**
 * Which bundle sources materialize, for which tools, under which path layout.
 *
 * `previewMaterializeBundleWriteTargets` and `materializeBundle` must resolve
 * to the same set of paths, because a refresh deletes the previously managed
 * files the preview names before the write pass runs. Both take this one object
 * so a caller cannot hand them differing manifests, tool filters, or layouts.
 */
export interface BundleMaterializationScope {
  repoRoot: string;
  bundleDir: string;
  manifest: BundleManifest;
  tools?: ToolName[];
  itemSelectors?: BundleItemSelector[];
  pathLayout?: ToolMaterializationLayout;
  disableModelInvocation?: boolean;
  resolvedBundleItemRefs?: ReadonlyMap<string, ResolvedBundleItemRef>;
}

interface CanonicalTargetItem {
  selector: BundleItemSelector;
  itemName: string;
  kind?: "directory" | "file";
  localPath?: string;
  nativeRelativePath?: string;
  resolvedRef?: ResolvedBundleItemRef;
}

/**
 * Predicts the initial repo-relative files a bundle targets before any
 * conflict-resolution overwrites are applied.
 *
 * This is a side-effect-free preview used by higher-level safety checks such as
 * root-instruction shadow protection, where Skul needs to know the exact
 * root-instruction targets before it removes existing managed files or writes
 * new content.
 */
export function previewMaterializeBundleWriteTargets(
  options: BundleMaterializationScope,
): string[] {
  const writeTargets: Array<{
    repoRelPath: string;
    toolName: ToolName;
    allowDuplicatePath?: boolean;
  }> = [];
  const pathLayout = options.pathLayout ?? PROJECT_TOOL_MATERIALIZATION_LAYOUT;
  const toolEntries =
    options.tools && options.tools.length > 0
      ? Object.entries(options.manifest.tools).filter(([toolName]) =>
          options.tools!.includes(toolName as ToolName),
        )
      : Object.entries(options.manifest.tools);

  for (const [toolName, targets] of toolEntries) {
    for (const [targetName, target] of Object.entries(targets)) {
      const targetDefinition = getToolDefinition(toolName as ToolName)?.targets[
        targetName as ToolTargetName
      ];
      const allowDuplicatePath =
        targetName === "mcp" || targetName === "root_instruction";

      if (targetName === "mcp") {
        if (!isMcpItemSelected(options.itemSelectors)) {
          continue;
        }

        const repoRelativePath = resolveMcpRepoRelPath({
          toolName: toolName as ToolName,
          repoRoot: options.repoRoot,
          pathLayout,
        });

        if (repoRelativePath) {
          writeTargets.push({
            repoRelPath: repoRelativePath,
            toolName: toolName as ToolName,
            allowDuplicatePath,
          });
        }

        continue;
      }

      if (targetDefinition?.kind === "file") {
        if (!isRootInstructionItemSelected(options.itemSelectors)) {
          continue;
        }

        for (const repoRelativePath of previewRootInstructionWriteTargets({
          bundleDir: options.bundleDir,
          sourcePath: target.path,
          toolName: toolName as ToolName,
          targetName: targetName as ToolTargetName,
          repoRoot: options.repoRoot,
          pathLayout,
          resolvedBundleItemRefs: options.resolvedBundleItemRefs,
        })) {
          writeTargets.push({
            repoRelPath: repoRelativePath,
            toolName: toolName as ToolName,
            allowDuplicatePath,
          });
        }

        continue;
      }

      if (
        isNativeSourcePath(
          toolName as ToolName,
          targetName as ToolTargetName,
          target.path,
        )
      ) {
        for (const repoRelativePath of previewNativeTargetWriteTargets({
          bundleDir: options.bundleDir,
          sourcePath: target.path,
          toolName: toolName as ToolName,
          targetName: targetName as ToolTargetName,
          repoRoot: options.repoRoot,
          itemSelectors: options.itemSelectors,
          pathLayout,
          resolvedBundleItemRefs: options.resolvedBundleItemRefs,
        })) {
          writeTargets.push({
            repoRelPath: repoRelativePath,
            toolName: toolName as ToolName,
            allowDuplicatePath,
          });
        }

        continue;
      }

      for (const repoRelativePath of previewCanonicalTargetWriteTargets({
        bundleDir: options.bundleDir,
        sourcePath: target.path,
        toolName: toolName as ToolName,
        targetName: targetName as ToolTargetName,
        repoRoot: options.repoRoot,
        itemSelectors: options.itemSelectors,
        pathLayout,
        disableModelInvocation: options.disableModelInvocation,
        resolvedBundleItemRefs: options.resolvedBundleItemRefs,
      })) {
        writeTargets.push({
          repoRelPath: repoRelativePath,
          toolName: toolName as ToolName,
          allowDuplicatePath,
        });
      }
    }
  }

  assertPlannedWritePathCollisions(writeTargets);
  return Array.from(
    new Set(writeTargets.map((target) => target.repoRelPath)),
  ).sort((left, right) => left.localeCompare(right));
}

/** One file a plan will land on disk, with its content already resolved. */
interface PlannedFileWrite {
  repoRelPath: string;
  content: string | Buffer;
  /** The source file's permission bits, so a copied executable stays executable. */
  mode?: number;
  toolName: ToolName;
  /** Shared outputs such as root instructions and merged MCP configs may repeat. */
  allowDuplicatePath?: boolean;
}

interface BundleMaterializationPlan {
  tools: Map<ToolName, PlannedToolWrites>;
  symlinks: Map<string, SymlinkConflictResolution>;
}

/** Everything one tool's materialization does, resolved before any of it happens. */
interface PlannedToolWrites {
  symlinks: Map<string, SymlinkConflictResolution>;
  resolveSymlinkConflict: PromptClient["resolveSymlinkConflict"] | undefined;
  writes: PlannedFileWrite[];
  /** Repo-relative files the registry records as owned by this tool. */
  ownedFiles: string[];
  /** The subset of `ownedFiles` other bundles may also write into. */
  sharedFiles: Set<string>;
  /** MCP configuration files this plan brings into existence. */
  createdMcpFiles: Set<string>;
  /** Repo-relative directories Skul brings into existence, and so owns. */
  ownedDirectories: Set<string>;
  /** Parent directories created for MCP configuration files. */
  createdMcpDirectories: Set<string>;
  /** MCP server names this tool now owns in each shared configuration file. */
  mcpServers: Record<string, string[]>;
}

export interface MaterializeBundleOptions extends BundleMaterializationScope {
  resolveSymlinkConflict?: PromptClient["resolveSymlinkConflict"];
  bundleName?: string;
  bundleSource?: string;
  assertSafeWriteTarget?: (repoRelativePath: string) => void;
  /**
   * Repo-relative paths materialization resolves but does not write, because the
   * tracked-shadow lifecycle writes them instead to keep a committed file clean
   * in `git status`. They are absent from the result, so nothing records them
   * here as managed.
   */
  deferredWriteTargets?: Set<string>;
  /**
   * The user's own content for each root-instruction output path, which Skul
   * composes its managed block onto. Keyed by the repo-relative paths
   * `previewMaterializeBundleWriteTargets` reports, and captured before the
   * first bundle of a run writes, so that applying several bundles composes onto
   * one base rather than onto each other's output. Falls back to reading the
   * file when a path is absent.
   */
  rootInstructionBaseContents?: Record<string, string>;
  rootInstructionMode?: RootInstructionMode;
  resolveFileConflict?: (
    conflictPath: string,
  ) => Promise<FileConflictResolution>;
  /** Skul's bundle cache root, used to derive the bundle's ${PLUGIN_DATA} directory. */
  libraryDir?: string;
  /**
   * MCP server names this bundle already owns per configuration file, which it
   * may overwrite. Anything else in the file belongs to the user or another
   * bundle and is refused rather than replaced.
   *
   * Keyed by the same repo-relative paths the result reports, so a caller holding
   * a previous result can feed it straight back on a refresh.
   */
  existingMcpServers?: Record<string, string[]>;
}

/**
 * Materializes a bundle into the repository, returning the files and
 * directories that became owned by each tool.
 *
 * Callers may optionally provide `assertSafeWriteTarget` to veto individual
 * writes before they happen and `resolveFileConflict` to overwrite or abort
 * colliding outputs.
 *
 * Every write is resolved before the first one lands. Reading a bundle source,
 * translating it, and settling a collision can all fail, and failing partway
 * through a run that wrote as it went would leave files on disk that no registry
 * entry records, so nothing later could remove them. Resolving the whole set
 * first confines those failures to a pass that touches nothing.
 *
 * The write pass is not rolled back. A filesystem error partway through it — no
 * space, a read-only mount, a directory whose path is held by a regular file —
 * still leaves whatever already landed behind.
 */
export async function materializeBundle(
  options: MaterializeBundleOptions,
): Promise<MaterializeBundleResult> {
  return applyBundleMaterializationPlan(
    options.repoRoot,
    await planBundleMaterialization(options),
  );
}

/**
 * Resolves the path and final content of every write the manifest calls for,
 * without touching the worktree.
 */
async function planBundleMaterialization(
  options: MaterializeBundleOptions,
): Promise<BundleMaterializationPlan> {
  const plans = new Map<ToolName, PlannedToolWrites>();
  const symlinks = new Map<string, SymlinkConflictResolution>();
  // Repo-relative paths an earlier write in this run already claimed. Nothing is
  // on disk yet during planning, so this stands in for the filesystem when a
  // later target asks whether its destination is taken.
  const claimedWriteTargets = new Map<string, ToolName>();
  const pathLayout = options.pathLayout ?? PROJECT_TOOL_MATERIALIZATION_LAYOUT;
  const toolEntries =
    options.tools && options.tools.length > 0
      ? Object.entries(options.manifest.tools).filter(([toolName]) =>
          options.tools!.includes(toolName as ToolName),
        )
      : Object.entries(options.manifest.tools);
  const composedRootInstructionContents = isRootInstructionItemSelected(
    options.itemSelectors,
  )
    ? collectComposedRootInstructionContents({
        bundleDir: options.bundleDir,
        manifest: options.manifest,
        toolNames: toolEntries
          .filter(([, targets]) =>
            Object.keys(targets).includes("root_instruction"),
          )
          .map(([toolName]) => toolName as ToolName),
        resolvedBundleItemRefs: options.resolvedBundleItemRefs,
      })
    : {};
  const plannedMcpWrites = isMcpItemSelected(options.itemSelectors)
    ? planMcpTargetWrites({
        bundleDir: options.bundleDir,
        repoRoot: options.repoRoot,
        mcpSources: toolEntries.flatMap(([toolName, targets]) =>
          targets.mcp
            ? [[toolName as ToolName, targets.mcp.path] as const]
            : [],
        ),
        pathLayout,
        ...(options.libraryDir ? { libraryDir: options.libraryDir } : {}),
        ...(options.existingMcpServers
          ? { existingMcpServers: options.existingMcpServers }
          : {}),
        ...(options.deferredWriteTargets
          ? { deferredWriteTargets: options.deferredWriteTargets }
          : {}),
        ...(options.assertSafeWriteTarget
          ? { assertSafeWriteTarget: options.assertSafeWriteTarget }
          : {}),
      })
    : new Map<ToolName, PlannedMcpWrite>();

  for (const [toolName, targets] of toolEntries) {
    const toolPlan: PlannedToolWrites = {
      symlinks,
      resolveSymlinkConflict: options.resolveSymlinkConflict,
      writes: [],
      ownedFiles: [],
      sharedFiles: new Set<string>(),
      createdMcpFiles: new Set<string>(),
      ownedDirectories: new Set<string>(),
      createdMcpDirectories: new Set<string>(),
      mcpServers: {},
    };

    for (const [targetName, target] of Object.entries(targets)) {
      const targetDefinition = getToolDefinition(toolName as ToolName)?.targets[
        targetName as ToolTargetName
      ];

      if (targetName === "mcp") {
        const plannedWrite = plannedMcpWrites.get(toolName as ToolName);

        if (plannedWrite) {
          await foldMcpWriteIntoToolPlan({
            plannedWrite,
            repoRoot: options.repoRoot,
            toolName: toolName as ToolName,
            toolPlan,
            claimedWriteTargets,
            assertSafeWriteTarget: options.assertSafeWriteTarget,
          });
        }

        continue;
      }

      if (targetDefinition?.kind === "file") {
        if (!isRootInstructionItemSelected(options.itemSelectors)) {
          continue;
        }

        await planRootInstructionTarget({
          bundleDir: options.bundleDir,
          sourcePath: target.path,
          toolName: toolName as ToolName,
          targetName: targetName as ToolTargetName,
          repoRoot: options.repoRoot,
          toolPlan,
          claimedWriteTargets,
          assertSafeWriteTarget: options.assertSafeWriteTarget,
          deferredWriteTargets: options.deferredWriteTargets,
          composedRootInstructionContents,
          rootInstructionBaseContents: options.rootInstructionBaseContents,
          rootInstructionMode: options.rootInstructionMode,
          bundleName: options.bundleName ?? options.manifest.name ?? "bundle",
          bundleSource: options.bundleSource,
          resolveFileConflict: options.resolveFileConflict,
          pathLayout,
          resolvedBundleItemRefs: options.resolvedBundleItemRefs,
        });
        continue;
      }

      if (
        isNativeSourcePath(
          toolName as ToolName,
          targetName as ToolTargetName,
          target.path,
        )
      ) {
        await planNativeTarget({
          bundleDir: options.bundleDir,
          sourcePath: target.path,
          toolName: toolName as ToolName,
          targetName: targetName as ToolTargetName,
          repoRoot: options.repoRoot,
          toolPlan,
          claimedWriteTargets,
          assertSafeWriteTarget: options.assertSafeWriteTarget,
          resolveFileConflict: options.resolveFileConflict,
          itemSelectors: options.itemSelectors,
          pathLayout,
          resolvedBundleItemRefs: options.resolvedBundleItemRefs,
        });
      } else {
        // Canonical path: apply cross-tool content transforms via bundle-translation.
        await planCanonicalTarget({
          bundleDir: options.bundleDir,
          sourcePath: target.path,
          toolName: toolName as ToolName,
          targetName: targetName as ToolTargetName,
          repoRoot: options.repoRoot,
          toolPlan,
          claimedWriteTargets,
          assertSafeWriteTarget: options.assertSafeWriteTarget,
          resolveFileConflict: options.resolveFileConflict,
          itemSelectors: options.itemSelectors,
          pathLayout,
          disableModelInvocation: options.disableModelInvocation,
          resolvedBundleItemRefs: options.resolvedBundleItemRefs,
        });
      }
    }

    planMissingAncestorDirectories(toolPlan.ownedDirectories, options.repoRoot);

    for (const directory of toolPlan.ownedDirectories) {
      if (
        [...symlinks].some(
          ([link, resolution]) =>
            resolution.action === "skip" &&
            (directory === link || directory.startsWith(`${link}/`)),
        )
      ) {
        toolPlan.ownedDirectories.delete(directory);
      }
    }
    plans.set(toolName as ToolName, toolPlan);
  }

  assertPlannedWritePathCollisions(
    Array.from(plans.values()).flatMap((toolPlan) => toolPlan.writes),
  );

  return { tools: plans, symlinks };
}

function assertPlannedWritePathCollisions(
  entries: Iterable<{
    repoRelPath: string;
    toolName?: ToolName;
    allowDuplicatePath?: boolean;
  }>,
): void {
  const files = new Map<
    string,
    {
      repoRelPath: string;
      allowDuplicatePath: boolean;
      toolName: ToolName | undefined;
    }
  >();
  const directories = new Map<string, string>();

  for (const entry of entries) {
    const allowDuplicatePath = entry.allowDuplicatePath === true;
    const foldedPath = entry.repoRelPath.toLowerCase();
    const existingFile = files.get(foldedPath);

    if (existingFile) {
      if (existingFile.repoRelPath !== entry.repoRelPath) {
        throw new Error(
          `Case-insensitive path conflict detected: ${existingFile.repoRelPath} and ${entry.repoRelPath}`,
        );
      }

      if (
        (!existingFile.allowDuplicatePath || !allowDuplicatePath) &&
        existingFile.toolName === entry.toolName
      ) {
        throw new Error(`Conflict detected: ${entry.repoRelPath}`);
      }
    }

    if (directories.has(foldedPath)) {
      throw new Error(`Conflict detected: ${entry.repoRelPath}`);
    }

    const segments = entry.repoRelPath.split("/");

    for (let index = 1; index < segments.length; index++) {
      const actualDir = segments.slice(0, index).join("/");
      const foldedDir = actualDir.toLowerCase();
      const existingDir = directories.get(foldedDir);

      if (existingDir !== undefined) {
        if (existingDir !== actualDir) {
          throw new Error(
            `Case-insensitive path conflict detected: ${existingDir} and ${actualDir}`,
          );
        }
      } else {
        directories.set(foldedDir, actualDir);
      }

      const fileAtDir = files.get(foldedDir);

      if (fileAtDir) {
        throw new Error(`Conflict detected: ${fileAtDir.repoRelPath}`);
      }
    }

    if (!existingFile) {
      files.set(foldedPath, {
        repoRelPath: entry.repoRelPath,
        allowDuplicatePath,
        toolName: entry.toolName,
      });
    }
  }
}

/** Performs a resolved plan: the only pass that touches the worktree. */
function applyBundleMaterializationPlan(
  repoRoot: string,
  plan: BundleMaterializationPlan,
): MaterializeBundleResult {
  const byTool: MaterializeBundleResult["byTool"] = {};
  const createdMcpFiles = new Set<string>();
  const createdMcpDirectories = new Set<string>();

  for (const [link, resolution] of plan.symlinks) {
    if (resolution.action === "replace") {
      fs.unlinkSync(repoAbsPath(repoRoot, link));
    }
  }

  for (const [toolName, toolPlan] of plan.tools) {
    for (const directory of toolPlan.ownedDirectories) {
      fs.mkdirSync(repoAbsPath(repoRoot, directory), { recursive: true });
    }

    for (const write of toolPlan.writes) {
      const absPath = repoAbsPath(repoRoot, write.repoRelPath);
      fs.mkdirSync(path.dirname(absPath), { recursive: true });
      writeFileAtomic(absPath, write.content, write.mode);
    }

    byTool[toolName] = {
      files: toolPlan.ownedFiles.sort(shallowestFirst),
      sharedFiles: Array.from(toolPlan.sharedFiles).sort(shallowestFirst),
      directories: Array.from(toolPlan.ownedDirectories).sort(deepestFirst),
      mcpServers: toolPlan.mcpServers,
    };
    for (const filePath of toolPlan.createdMcpFiles) {
      createdMcpFiles.add(filePath);
    }
    for (const directory of toolPlan.createdMcpDirectories) {
      createdMcpDirectories.add(directory);
    }
  }

  return {
    byTool,
    createdMcpFiles: Array.from(createdMcpFiles).sort(shallowestFirst),
    createdMcpDirectories: Array.from(createdMcpDirectories).sort(deepestFirst),
  };
}

/** Orders paths parents first, the order they have to be created in. */
function shallowestFirst(left: string, right: string): number {
  const depthDifference = pathDepth(left) - pathDepth(right);
  return depthDifference !== 0 ? depthDifference : left.localeCompare(right);
}

/** Orders paths children first, the order they have to be removed in. */
function deepestFirst(left: string, right: string): number {
  const depthDifference = pathDepth(right) - pathDepth(left);
  return depthDifference !== 0 ? depthDifference : left.localeCompare(right);
}

/** Rejects absolute, traversing, or filesystem-unsafe repository write paths. */
function assertRepoRelativeWritePath(repoRelPath: string): void {
  const segments = repoRelPath.split("/");

  if (
    path.posix.isAbsolute(repoRelPath) ||
    path.win32.isAbsolute(repoRelPath) ||
    segments.some((segment) => !isSafePathSegment(segment))
  ) {
    throw new Error(
      `Refusing to write outside the repository or use an unsafe path: ${repoRelPath}`,
    );
  }
}

/** Remaps a translated path and rejects traversal or filesystem-unsafe segments. */
function remapTranslatedRepoRelPath(
  pathLayout: ToolMaterializationLayout,
  toolName: ToolName,
  repoRelPath: string,
): string {
  const remapped = pathLayout.remapRepoRelPath(toolName, repoRelPath);
  assertRepoRelativeWritePath(remapped);
  return remapped;
}

/** Resolves a slash-delimited repo-relative path against the repository root. */
function repoAbsPath(repoRoot: string, repoRelPath: string): string {
  return path.join(repoRoot, ...repoRelPath.split("/"));
}

/** Expresses an absolute path as a slash-delimited repo-relative one. */
function repoRelPathOf(repoRoot: string, absPath: string): string {
  return path.relative(repoRoot, absPath).split(path.sep).join("/");
}

async function planRootInstructionTarget(options: {
  bundleDir: string;
  sourcePath: string;
  toolName: ToolName;
  targetName: ToolTargetName;
  repoRoot: string;
  toolPlan: PlannedToolWrites;
  claimedWriteTargets: Map<string, ToolName>;
  assertSafeWriteTarget?: (repoRelativePath: string) => void;
  deferredWriteTargets?: Set<string>;
  composedRootInstructionContents: Record<string, string>;
  allowDuplicatePath?: boolean;
  rootInstructionBaseContents?: Record<string, string>;
  rootInstructionMode?: RootInstructionMode;
  bundleName: string;
  bundleSource?: string;
  resolveFileConflict:
    | ((conflictPath: string) => Promise<FileConflictResolution>)
    | undefined;
  pathLayout: ToolMaterializationLayout;
  resolvedBundleItemRefs?: ReadonlyMap<string, ResolvedBundleItemRef>;
}): Promise<void> {
  if (options.targetName !== "root_instruction") {
    throw new Error(`Unsupported file target: ${options.targetName}`);
  }

  const expectedPath = resolveOptionalDirectoryTargetRoot({
    pathLayout: options.pathLayout,
    toolName: options.toolName,
    targetName: options.targetName,
    repoRoot: options.repoRoot,
  });

  if (expectedPath === null) {
    throw new Error(
      `Tool ${options.toolName} does not support ${options.targetName}`,
    );
  }

  const translatedContentByPath = readTranslatedRootInstructionTargets({
    bundleDir: options.bundleDir,
    sourcePath: options.sourcePath,
    toolName: options.toolName,
    resolvedBundleItemRefs: options.resolvedBundleItemRefs,
  });

  for (const [origRelPath, content] of Object.entries(
    translatedContentByPath,
  )) {
    const repoRelPath = remapTranslatedRepoRelPath(
      options.pathLayout,
      options.toolName,
      origRelPath,
    );

    if (repoRelPath !== expectedPath) {
      throw new Error(
        `Cannot write root instruction outside ${expectedPath}: ${repoRelPath}`,
      );
    }

    // Tools sharing one root-instruction file compose into a single write, which
    // every one of them still owns.
    if (options.claimedWriteTargets.has(repoRelPath)) {
      options.toolPlan.ownedFiles.push(repoRelPath);
      continue;
    }

    if (options.deferredWriteTargets?.has(repoRelPath)) {
      continue;
    }

    await planTranslatedFile({
      repoRelPath,
      content: renderRootInstructionDocument({
        repoRoot: options.repoRoot,
        repoRelPath,
        rootInstructionBaseContents: options.rootInstructionBaseContents,
        rootInstructionMode: options.rootInstructionMode,
        bundleName: options.bundleName,
        bundleSource: options.bundleSource,
        composedContent:
          options.composedRootInstructionContents[origRelPath] ?? content,
      }),
      repoRoot: options.repoRoot,
      toolName: options.toolName,
      toolPlan: options.toolPlan,
      reservedDestinations: new Set<string>(),
      claimedWriteTargets: options.claimedWriteTargets,
      assertSafeWriteTarget: options.assertSafeWriteTarget,
      allowExistingFileOverwrite: true,
      allowDuplicatePath: true,
      resolveFileConflict: options.resolveFileConflict,
      targetRoot: "",
    });
  }
}

/**
 * Resolves the repo-relative MCP configuration path for one tool, or null when
 * the active layout has no MCP location for it.
 *
 * Every part of Skul that needs this path — the write, the tracked shadow, and
 * the reverse lookup on removal — resolves it here, because a divergence would
 * silently write a committed file directly instead of shadowing it.
 *
 * Global (`--global`) materialization resolves an MCP path only for the tools
 * whose global layout declares one; the rest have no stable global location and
 * return null here, which drops their servers from the write.
 */
export function resolveMcpRepoRelPath(options: {
  toolName: ToolName;
  repoRoot: string;
  pathLayout?: ToolMaterializationLayout;
}): string | null {
  if (!supportsMcpConfig(options.toolName)) {
    return null;
  }

  const destinationPath = (
    options.pathLayout ?? PROJECT_TOOL_MATERIALIZATION_LAYOUT
  ).resolveToolTargetPath(options.toolName, "mcp", options.repoRoot);

  if (destinationPath === null) {
    return null;
  }

  const repoRelPath = repoRelPathOf(options.repoRoot, destinationPath);
  assertRepoRelativeWritePath(repoRelPath);
  return repoRelPath;
}

/** Reads and parses a bundle's MCP declarations, refusing an unsafe source file. */
export function readBundleMcpDeclarations(options: {
  bundleDir: string;
  sourcePath: string;
}): Record<string, McpServer> {
  const sourceFile = path.join(
    options.bundleDir,
    ...options.sourcePath.split("/"),
  );
  assertBundleTargetFile(sourceFile, options.sourcePath);

  return readBundleMcpServers({ sourceFile, sourcePath: options.sourcePath });
}

/** One tool's MCP configuration write, fully resolved and ready to land on disk. */
interface PlannedMcpWrite {
  repoRelPath: string;
  content: string;
  serverNames: string[];
  /** True when Skul is bringing the file into existence, and so owns it. */
  created: boolean;
}

/**
 * Resolves every MCP configuration write before the first one happens.
 *
 * Merging can fail — a bundle declaring a server the user already has, a config
 * Skul cannot parse — and failing partway through the tool loop would leave
 * files on disk that no registry entry records, so no later command could
 * remove them. Planning all of them up front makes the MCP step either succeed
 * or touch nothing.
 */
function planMcpTargetWrites(options: {
  bundleDir: string;
  repoRoot: string;
  mcpSources: ReadonlyArray<readonly [ToolName, string]>;
  pathLayout: ToolMaterializationLayout;
  libraryDir?: string;
  existingMcpServers?: Record<string, string[]>;
  deferredWriteTargets?: Set<string>;
  assertSafeWriteTarget?: (repoRelativePath: string) => void;
}): Map<ToolName, PlannedMcpWrite> {
  const plans = new Map<ToolName, PlannedMcpWrite>();
  const claimedPaths = new Set<string>();
  const declarationsBySource = new Map<string, Record<string, McpServer>>();

  for (const [toolName, sourcePath] of options.mcpSources) {
    const repoRelPath = resolveMcpRepoRelPath({
      toolName,
      repoRoot: options.repoRoot,
      pathLayout: options.pathLayout,
    });

    if (
      !repoRelPath ||
      claimedPaths.has(repoRelPath) ||
      // A tracked target is written by the shadow lifecycle instead, which
      // keeps the committed file clean in `git status`.
      options.deferredWriteTargets?.has(repoRelPath)
    ) {
      continue;
    }

    const link = findSymlinkInPath(options.repoRoot, repoRelPath);
    if (link) {
      throw new Error(`MCP configuration path must not be a symlink: ${link}`);
    }
    options.assertSafeWriteTarget?.(repoRelPath);

    let servers = declarationsBySource.get(sourcePath);

    if (!servers) {
      servers = readBundleMcpDeclarations({
        bundleDir: options.bundleDir,
        sourcePath,
      });
      declarationsBySource.set(sourcePath, servers);
    }

    const existingContent = readExistingMcpConfig(
      path.join(options.repoRoot, ...repoRelPath.split("/")),
      repoRelPath,
    );
    if (toolName === "zcode" && Object.keys(servers).length > 0) {
      assertZcodeMcpFallbackPreserved(options.repoRoot, existingContent);
    }
    const merged = mergeMcpConfigDocument({
      toolName,
      servers,
      pluginPaths: resolveMcpPluginPaths({
        bundleDir: options.bundleDir,
        ...(options.libraryDir ? { libraryDir: options.libraryDir } : {}),
      }),
      ...(existingContent !== null ? { existingContent } : {}),
      ownedServerNames: options.existingMcpServers?.[repoRelPath] ?? [],
      configPath: repoRelPath,
    });

    claimedPaths.add(repoRelPath);
    plans.set(toolName, {
      repoRelPath,
      content: merged.content,
      serverNames: merged.serverNames,
      created: existingContent === null,
    });
  }

  return plans;
}

/** ZCode ignores generic servers once its native config contains any server. */
function assertZcodeMcpFallbackPreserved(
  repoRoot: string,
  nativeContent: string | null,
): void {
  const fallbackPath = path.join(repoRoot, ".agents/mcp.json");
  if (!fs.existsSync(fallbackPath)) return;

  let fallback: unknown;
  let native: unknown;
  try {
    fallback = JSON.parse(fs.readFileSync(fallbackPath, "utf8"));
    native = nativeContent ? JSON.parse(nativeContent) : {};
  } catch {
    return;
  }

  const fallbackServers =
    fallback && typeof fallback === "object" && !Array.isArray(fallback)
      ? (fallback as Record<string, unknown>).mcpServers
      : undefined;
  const nativeMcp =
    native && typeof native === "object" && !Array.isArray(native)
      ? (native as Record<string, unknown>).mcp
      : undefined;
  const nativeServers =
    nativeMcp && typeof nativeMcp === "object" && !Array.isArray(nativeMcp)
      ? (nativeMcp as Record<string, unknown>).servers
      : undefined;

  if (
    fallbackServers &&
    typeof fallbackServers === "object" &&
    !Array.isArray(fallbackServers) &&
    Object.keys(fallbackServers).length > 0 &&
    (!nativeServers ||
      typeof nativeServers !== "object" ||
      Array.isArray(nativeServers) ||
      Object.keys(nativeServers).length === 0)
  ) {
    throw new Error(
      `Cannot install ZCode MCP servers: .agents/mcp.json already has servers that ZCode would stop loading once its native MCP configuration is written. Move those servers into ZCode's native config first.`,
    );
  }
}

/**
 * Reads a tool's current MCP configuration, refusing a target that is not a
 * regular file.
 *
 * Merging writes through whatever is at the path, and unlike an owned file this
 * write has no conflict prompt, so a symlink would silently carry Skul's
 * servers to a file outside the worktree.
 */
function readExistingMcpConfig(
  targetAbsPath: string,
  repoRelPath: string,
): string | null {
  let stats: fs.Stats;

  try {
    stats = fs.lstatSync(targetAbsPath);
  } catch {
    return null;
  }

  if (stats.isSymbolicLink()) {
    throw new Error(
      `MCP configuration path must not be a symlink: ${repoRelPath}`,
    );
  }

  if (!stats.isFile()) {
    throw new Error(`MCP configuration path must be a file: ${repoRelPath}`);
  }

  return fs.readFileSync(targetAbsPath, "utf8");
}

/**
 * Folds one resolved MCP configuration write into a tool's plan and records what
 * Skul will own in it.
 *
 * Only a file Skul brings into existence is recorded as a managed file. A file
 * that was already there is merged into but never owned, so removal subtracts
 * Skul's servers from it rather than deleting the user's file.
 */
async function foldMcpWriteIntoToolPlan(options: {
  plannedWrite: PlannedMcpWrite;
  repoRoot: string;
  toolName: ToolName;
  toolPlan: PlannedToolWrites;
  claimedWriteTargets: Map<string, ToolName>;
  assertSafeWriteTarget?: (repoRelativePath: string) => void;
}): Promise<void> {
  const { repoRelPath, content, serverNames, created } = options.plannedWrite;

  await planTranslatedFile({
    repoRelPath,
    content,
    repoRoot: options.repoRoot,
    toolName: options.toolName,
    toolPlan: options.toolPlan,
    reservedDestinations: new Set<string>(),
    claimedWriteTargets: options.claimedWriteTargets,
    assertSafeWriteTarget: options.assertSafeWriteTarget,
    allowExistingFileOverwrite: true,
    allowDuplicatePath: true,
    ownsFile: created,
    resolveFileConflict: undefined,
    targetRoot: "",
  });

  if (created) {
    options.toolPlan.sharedFiles.add(repoRelPath);
    options.toolPlan.createdMcpFiles.add(repoRelPath);
    for (const directory of options.toolPlan.ownedDirectories) {
      if (repoRelPath.startsWith(`${directory}/`)) {
        options.toolPlan.createdMcpDirectories.add(directory);
      }
    }
  }

  options.toolPlan.mcpServers[repoRelPath] = serverNames;
}

async function planNativeTarget(options: {
  bundleDir: string;
  sourcePath: string;
  toolName: ToolName;
  targetName: ToolTargetName;
  repoRoot: string;
  toolPlan: PlannedToolWrites;
  claimedWriteTargets: Map<string, ToolName>;
  assertSafeWriteTarget?: (repoRelativePath: string) => void;
  resolveFileConflict:
    | ((conflictPath: string) => Promise<FileConflictResolution>)
    | undefined;
  itemSelectors?: BundleItemSelector[];
  pathLayout: ToolMaterializationLayout;
  resolvedBundleItemRefs?: ReadonlyMap<string, ResolvedBundleItemRef>;
}): Promise<void> {
  const targetRoot = resolveOptionalDirectoryTargetRoot({
    pathLayout: options.pathLayout,
    toolName: options.toolName,
    targetName: options.targetName,
    repoRoot: options.repoRoot,
  });

  if (targetRoot === null) {
    return;
  }

  const destinationDir = repoAbsPath(options.repoRoot, targetRoot);
  const reservedDestinations = new Set<string>();
  const plannedTargetPaths = new Map<string, string>();

  for (const item of listNativeTargetItems(options)) {
    const sourcePath = item.resolvedRef?.path ?? item.localPath;
    const nativeRelativePath = item.nativeRelativePath;

    if (!sourcePath || !nativeRelativePath) {
      throw new Error(`Bundle item has no source path: ${item.selector}`);
    }

    if (item.resolvedRef?.description !== undefined) {
      const translated = translateCanonicalTargetItem({
        item,
        toolName: options.toolName,
        targetName: options.targetName,
      });
      for (const origRelPath of Object.keys(translated)) {
        assertUniqueTargetWritePath(
          plannedTargetPaths,
          remapTranslatedRepoRelPath(
            options.pathLayout,
            options.toolName,
            origRelPath,
          ),
        );
      }
      const translatedTargetRoot = resolveTranslatedTargetRoot({
        translated,
        pathLayout: options.pathLayout,
        toolName: options.toolName,
        targetName: options.targetName,
        repoRoot: options.repoRoot,
      });
      const translatedItemResolver =
        options.targetName === "skills"
          ? createTranslatedItemConflictResolver({
              translated,
              pathLayout: options.pathLayout,
              toolName: options.toolName,
              targetRoot: translatedTargetRoot,
              resolveFileConflict: options.resolveFileConflict,
            })
          : options.resolveFileConflict;
      await planTranslatedItemFiles({
        translated,
        pathLayout: options.pathLayout,
        toolName: options.toolName,
        repoRoot: options.repoRoot,
        toolPlan: options.toolPlan,
        reservedDestinations,
        claimedWriteTargets: options.claimedWriteTargets,
        assertSafeWriteTarget: options.assertSafeWriteTarget,
        resolveFileConflict: translatedItemResolver,
        targetRoot: translatedTargetRoot,
      });
      continue;
    }

    assertRepoRelativeWritePath(nativeRelativePath);
    const destinationPath = path.join(destinationDir, nativeRelativePath);

    if (!fs.existsSync(destinationDir)) {
      options.toolPlan.ownedDirectories.add(targetRoot);
    }

    if (item.kind === "directory") {
      await planDirectoryCopy({
        sourceDir: sourcePath,
        destinationDir: destinationPath,
        targetRootAbsPath: destinationDir,
        toolName: options.toolName,
        toolPlan: options.toolPlan,
        reservedDestinations,
        claimedWriteTargets: options.claimedWriteTargets,
        repoRoot: options.repoRoot,
        assertSafeWriteTarget: options.assertSafeWriteTarget,
        resolveFileConflict: createItemScopedConflictResolver({
          itemRelativePath: nativeRelativePath,
          resolveFileConflict: options.resolveFileConflict,
        }),
      });
      continue;
    }

    await planFileCopy({
      sourcePath,
      destinationPath,
      targetRootAbsPath: destinationDir,
      toolName: options.toolName,
      toolPlan: options.toolPlan,
      reservedDestinations,
      claimedWriteTargets: options.claimedWriteTargets,
      repoRoot: options.repoRoot,
      assertSafeWriteTarget: options.assertSafeWriteTarget,
      resolveFileConflict: options.resolveFileConflict,
    });
  }
}

async function planTranslatedItemFiles(options: {
  translated: Record<string, string>;
  pathLayout: ToolMaterializationLayout;
  toolName: ToolName;
  repoRoot: string;
  toolPlan: PlannedToolWrites;
  reservedDestinations: Set<string>;
  claimedWriteTargets: Map<string, ToolName>;
  assertSafeWriteTarget?: (repoRelativePath: string) => void;
  resolveFileConflict:
    | ((conflictPath: string) => Promise<FileConflictResolution>)
    | undefined;
  targetRoot: string;
}): Promise<void> {
  for (const [origRelPath, content] of Object.entries(options.translated)) {
    const repoRelPath = remapTranslatedRepoRelPath(
      options.pathLayout,
      options.toolName,
      origRelPath,
    );
    await planTranslatedFile({
      repoRelPath,
      content,
      repoRoot: options.repoRoot,
      toolName: options.toolName,
      toolPlan: options.toolPlan,
      reservedDestinations: options.reservedDestinations,
      claimedWriteTargets: options.claimedWriteTargets,
      assertSafeWriteTarget: options.assertSafeWriteTarget,
      resolveFileConflict: options.resolveFileConflict,
      targetRoot: options.targetRoot,
    });
  }
}

function firstTranslatedPathSegment(options: {
  translated: Record<string, string>;
  pathLayout: ToolMaterializationLayout;
  toolName: ToolName;
  targetRoot: string;
}): string {
  const firstPath = Object.keys(options.translated)[0];

  if (!firstPath) {
    throw new Error("Translated item has no output paths");
  }

  const repoRelPath = remapTranslatedRepoRelPath(
    options.pathLayout,
    options.toolName,
    firstPath,
  );
  const relativePath = repoRelPath.slice(options.targetRoot.length + 1);
  const slashIndex = relativePath.indexOf("/");

  return slashIndex === -1 ? relativePath : relativePath.slice(0, slashIndex);
}

function createTranslatedItemConflictResolver(options: {
  translated: Record<string, string>;
  pathLayout: ToolMaterializationLayout;
  toolName: ToolName;
  targetRoot: string;
  resolveFileConflict:
    | ((conflictPath: string) => Promise<FileConflictResolution>)
    | undefined;
}): ((conflictPath: string) => Promise<FileConflictResolution>) | undefined {
  return createItemScopedConflictResolver({
    itemRelativePath: firstTranslatedPathSegment(options),
    resolveFileConflict: options.resolveFileConflict,
  });
}

function assertUniqueTargetWritePath(
  seen: Map<string, string>,
  repoRelPath: string,
): void {
  const foldedPath = repoRelPath.toLowerCase();

  if (seen.has(foldedPath)) {
    throw new Error(`Conflict detected: ${repoRelPath}`);
  }

  seen.set(foldedPath, repoRelPath);
}

function createItemScopedConflictResolver(options: {
  itemRelativePath: string;
  resolveFileConflict:
    | ((conflictPath: string) => Promise<FileConflictResolution>)
    | undefined;
}): ((conflictPath: string) => Promise<FileConflictResolution>) | undefined {
  if (!options.resolveFileConflict) {
    return undefined;
  }

  const resolveFileConflict = options.resolveFileConflict;
  let itemConflictResolved = false;
  const itemPath = options.itemRelativePath.split(path.sep).join("/");

  return async (conflictPath) => {
    if (conflictPath === itemPath || conflictPath.startsWith(`${itemPath}/`)) {
      if (!itemConflictResolved) {
        itemConflictResolved = true;
        return resolveFileConflict(itemPath);
      }

      return { action: "overwrite" };
    }

    return resolveFileConflict(conflictPath);
  };
}

function previewNativeTargetWriteTargets(options: {
  bundleDir: string;
  sourcePath: string;
  toolName: ToolName;
  targetName: ToolTargetName;
  repoRoot: string;
  itemSelectors?: BundleItemSelector[];
  pathLayout: ToolMaterializationLayout;
  resolvedBundleItemRefs?: ReadonlyMap<string, ResolvedBundleItemRef>;
}): string[] {
  const targetRoot = resolveOptionalDirectoryTargetRoot({
    pathLayout: options.pathLayout,
    toolName: options.toolName,
    targetName: options.targetName,
    repoRoot: options.repoRoot,
  });

  if (targetRoot === null) {
    return [];
  }

  const destinationDir = repoAbsPath(options.repoRoot, targetRoot);
  const seenTranslatedTargets = new Map<string, string>();

  const toRepoRelative = (absolutePath: string): string => {
    const repoRelPath = repoRelPathOf(options.repoRoot, absolutePath);
    assertRepoRelativeWritePath(repoRelPath);
    return repoRelPath;
  };

  return listNativeTargetItems(options).flatMap((item) => {
    if (item.resolvedRef?.description !== undefined) {
      const translated = translateCanonicalTargetItem({
        item,
        toolName: options.toolName,
        targetName: options.targetName,
      });
      resolveTranslatedTargetRoot({
        translated,
        pathLayout: options.pathLayout,
        toolName: options.toolName,
        targetName: options.targetName,
        repoRoot: options.repoRoot,
      });

      return Object.keys(translated).map((origRelPath) => {
        const repoRelPath = remapTranslatedRepoRelPath(
          options.pathLayout,
          options.toolName,
          origRelPath,
        );
        assertUniqueTargetWritePath(seenTranslatedTargets, repoRelPath);
        return repoRelPath;
      });
    }

    const sourcePath = item.resolvedRef?.path ?? item.localPath;
    const nativeRelativePath = item.nativeRelativePath;

    if (!sourcePath || !nativeRelativePath) {
      return [];
    }

    assertRepoRelativeWritePath(nativeRelativePath);

    if (item.kind === "directory") {
      return listRelativeFiles(sourcePath).map((relativePath) =>
        toRepoRelative(
          path.join(destinationDir, nativeRelativePath, relativePath),
        ),
      );
    }

    return [toRepoRelative(path.join(destinationDir, nativeRelativePath))];
  });
}

function listNativeTargetItems(options: {
  bundleDir: string;
  sourcePath: string;
  targetName: ToolTargetName;
  itemSelectors?: BundleItemSelector[];
  resolvedBundleItemRefs?: ReadonlyMap<string, ResolvedBundleItemRef>;
}): CanonicalTargetItem[] {
  const sourceDir = path.join(options.bundleDir, options.sourcePath);
  const items = new Map<BundleItemSelector, CanonicalTargetItem>();

  if (fs.existsSync(sourceDir)) {
    assertBundleTargetDirectory(sourceDir, options.sourcePath);

    for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
      assertNotSymlink(entry, sourceDir);
      const item = nativeTargetItemFromLocalEntry({
        entry,
        sourceDir,
        targetName: options.targetName,
      });

      if (!item || !isBundleItemSelectorSelected(options.itemSelectors, item)) {
        continue;
      }

      items.set(item.selector, item);
    }
  }

  for (const [selector, resolvedRef] of options.resolvedBundleItemRefs ?? []) {
    const item = nativeTargetItemFromResolvedRef({
      selector,
      targetName: options.targetName,
      resolvedRef,
    });

    if (!item || !isBundleItemSelectorSelected(options.itemSelectors, item)) {
      continue;
    }

    if (items.has(item.selector)) {
      throw new Error(
        `Bundle item reference conflicts with local bundle item: ${item.selector}`,
      );
    }

    items.set(item.selector, item);
  }

  if (
    !fs.existsSync(sourceDir) &&
    items.size === 0 &&
    isDirectoryTargetSelected(options.itemSelectors, options.targetName)
  ) {
    assertBundleTargetDirectory(sourceDir, options.sourcePath);
  }

  return Array.from(items.values()).sort((left, right) =>
    left.selector.localeCompare(right.selector),
  );
}

function nativeTargetItemFromLocalEntry(options: {
  entry: fs.Dirent;
  sourceDir: string;
  targetName: ToolTargetName;
}): CanonicalTargetItem | undefined {
  if (options.targetName === "skills") {
    if (options.entry.isDirectory()) {
      return {
        selector: `skills/${options.entry.name}`,
        itemName: options.entry.name,
        kind: "directory",
        localPath: path.join(options.sourceDir, options.entry.name),
        nativeRelativePath: options.entry.name,
      };
    }

    if (!options.entry.isFile()) {
      return undefined;
    }

    const itemName = stripKnownBundleItemExtension(options.entry.name);
    return {
      selector: `skills/${itemName}`,
      itemName,
      kind: "file",
      localPath: path.join(options.sourceDir, options.entry.name),
      nativeRelativePath: options.entry.name,
    };
  }

  if (options.targetName === "agents" && options.entry.isDirectory()) {
    return {
      selector: `agents/${options.entry.name}`,
      itemName: options.entry.name,
      kind: "directory",
      localPath: path.join(options.sourceDir, options.entry.name),
      nativeRelativePath: options.entry.name,
    };
  }

  if (options.targetName === "commands" || options.targetName === "agents") {
    if (!options.entry.isFile()) {
      return undefined;
    }

    const itemName = stripKnownBundleItemExtension(options.entry.name);
    return {
      selector: `${options.targetName}/${itemName}`,
      itemName,
      kind: "file",
      localPath: path.join(options.sourceDir, options.entry.name),
      nativeRelativePath: options.entry.name,
    };
  }

  return undefined;
}

function nativeTargetItemFromResolvedRef(options: {
  selector: BundleItemSelector;
  targetName: ToolTargetName;
  resolvedRef: ResolvedBundleItemRef;
}): CanonicalTargetItem | undefined {
  const [targetName, itemName] = options.selector.split("/");

  if (targetName !== options.targetName || !itemName) {
    return undefined;
  }

  const kind = targetName === "skills" ? "directory" : "file";
  const nativeRelativePath =
    kind === "directory"
      ? itemName
      : `${itemName}${nativeFileSuffix(options.resolvedRef.path)}`;

  return {
    selector: options.selector,
    itemName,
    kind,
    nativeRelativePath,
    resolvedRef: options.resolvedRef,
  };
}

function nativeFileSuffix(filePath: string): string {
  const basename = path.basename(filePath);
  const strippedName = stripKnownBundleItemExtension(basename);
  const suffix = basename.slice(strippedName.length);

  return suffix || ".md";
}

function readTranslatedRootInstructionTargets(options: {
  bundleDir: string;
  sourcePath: string;
  toolName: ToolName;
  resolvedBundleItemRefs?: ReadonlyMap<string, ResolvedBundleItemRef>;
}): Record<string, string> {
  const sourceFile =
    options.resolvedBundleItemRefs?.get("root-instruction")?.path ??
    path.join(options.bundleDir, options.sourcePath);
  assertBundleTargetFile(sourceFile, options.sourcePath);

  return translateRootInstruction({
    targetTool: toTranslationToolName(options.toolName),
    source: fs.readFileSync(sourceFile, "utf8"),
  });
}

function renderRootInstructionDocument(options: {
  repoRoot: string;
  repoRelPath: string;
  rootInstructionBaseContents?: Record<string, string>;
  rootInstructionMode?: RootInstructionMode;
  bundleName: string;
  bundleSource?: string;
  composedContent: string;
}): string {
  return ensureTrailingNewline(
    composeRootInstructionContent([
      options.rootInstructionMode === "replace"
        ? undefined
        : (options.rootInstructionBaseContents?.[options.repoRelPath] ??
          readExistingRootInstructionBaseContent(
            options.repoRoot,
            options.repoRelPath,
          )),
      wrapSkulManagedInstructionContent(
        wrapRootInstructionBundleContent({
          bundleName: options.bundleName,
          source: options.bundleSource,
          content: options.composedContent,
        }),
      ),
    ]),
  );
}

async function planDirectoryCopy(options: {
  sourceDir: string;
  destinationDir: string;
  targetRootAbsPath: string;
  toolName: ToolName;
  toolPlan: PlannedToolWrites;
  reservedDestinations: Set<string>;
  claimedWriteTargets: Map<string, ToolName>;
  repoRoot: string;
  assertSafeWriteTarget: ((repoRelativePath: string) => void) | undefined;
  resolveFileConflict:
    | ((conflictPath: string) => Promise<FileConflictResolution>)
    | undefined;
}): Promise<void> {
  for (const entry of fs.readdirSync(options.sourceDir, {
    withFileTypes: true,
  })) {
    assertNotSymlink(entry, options.sourceDir);

    const sourcePath = path.join(options.sourceDir, entry.name);
    const destinationPath = path.join(options.destinationDir, entry.name);

    if (entry.isDirectory()) {
      await planDirectoryCopy({
        ...options,
        sourceDir: sourcePath,
        destinationDir: destinationPath,
      });
      continue;
    }

    if (entry.isFile()) {
      await planFileCopy({
        sourcePath,
        destinationPath,
        targetRootAbsPath: options.targetRootAbsPath,
        toolName: options.toolName,
        toolPlan: options.toolPlan,
        reservedDestinations: options.reservedDestinations,
        claimedWriteTargets: options.claimedWriteTargets,
        repoRoot: options.repoRoot,
        assertSafeWriteTarget: options.assertSafeWriteTarget,
        resolveFileConflict: options.resolveFileConflict,
      });
    }
  }
}

async function planFileCopy(options: {
  sourcePath: string;
  destinationPath: string;
  targetRootAbsPath: string;
  toolName: ToolName;
  toolPlan: PlannedToolWrites;
  reservedDestinations: Set<string>;
  claimedWriteTargets: Map<string, ToolName>;
  repoRoot: string;
  assertSafeWriteTarget: ((repoRelativePath: string) => void) | undefined;
  resolveFileConflict:
    | ((conflictPath: string) => Promise<FileConflictResolution>)
    | undefined;
}): Promise<void> {
  assertBundleTargetFile(options.sourcePath, options.sourcePath);
  const repoRelPath = repoRelPathOf(options.repoRoot, options.destinationPath);
  assertRepoRelativeWritePath(repoRelPath);
  const symlinkAction = await planSymlinkConflict(
    options.repoRoot,
    options.destinationPath,
    options.toolPlan,
  );
  if (symlinkAction === "skip") return;
  const relativePath = path
    .relative(options.targetRootAbsPath, options.destinationPath)
    .split(path.sep)
    .join("/");
  if (options.reservedDestinations.has(relativePath)) {
    throw new Error(`Conflict detected: ${relativePath}`);
  }
  const claimedBy = options.claimedWriteTargets.get(repoRelPath);
  if (claimedBy !== undefined && claimedBy !== options.toolName) {
    options.reservedDestinations.add(relativePath);
    options.toolPlan.ownedFiles.push(repoRelPath);
    return;
  }
  await settleDestinationConflict({
    replacingSymlink: symlinkAction === "replace",
    destinationPath: options.destinationPath,
    targetRootAbsPath: options.targetRootAbsPath,
    reservedDestinations: options.reservedDestinations,
    claimedWriteTargets: options.claimedWriteTargets,
    repoRoot: options.repoRoot,
    resolveFileConflict: options.resolveFileConflict,
  });

  planOwnedParentDirectories(
    path.dirname(options.destinationPath),
    options.targetRootAbsPath,
    options.toolPlan.ownedDirectories,
    options.repoRoot,
  );
  options.assertSafeWriteTarget?.(repoRelPath);
  options.toolPlan.writes.push({
    repoRelPath,
    content: fs.readFileSync(options.sourcePath),
    mode: fs.statSync(options.sourcePath).mode & 0o777,
    toolName: options.toolName,
  });
  options.reservedDestinations.add(relativePath);
  options.claimedWriteTargets.set(repoRelPath, options.toolName);
  options.toolPlan.ownedFiles.push(repoRelPath);
}

/** Resolves each link once; replacement is deferred until every write is planned. */
async function planSymlinkConflict(
  repoRoot: string,
  destinationPath: string,
  toolPlan: PlannedToolWrites,
): Promise<"skip" | "replace" | undefined> {
  const relativePath = repoRelPathOf(repoRoot, destinationPath);
  const link = findSymlinkInPath(repoRoot, relativePath);
  if (!link) return undefined;

  let resolution = toolPlan.symlinks.get(link);
  if (!resolution) {
    const target = fs.readlinkSync(repoAbsPath(repoRoot, link));
    if (!toolPlan.resolveSymlinkConflict) {
      throw new Error(
        `Symlink conflict: ${link} -> ${target}\nHint: run interactively to skip it or replace the link with a Skul-managed copy.`,
      );
    }
    resolution = await toolPlan.resolveSymlinkConflict(link, target);
    toolPlan.symlinks.set(link, resolution);
  }
  if (resolution.action === "replace") {
    let directory = path.dirname(relativePath);
    while (directory === link || directory.startsWith(`${link}/`)) {
      toolPlan.ownedDirectories.add(directory);
      directory = path.dirname(directory);
    }
  }
  return resolution.action;
}

/** Refuses a taken destination, or lets the caller decide to overwrite it. */
async function settleDestinationConflict(options: {
  replacingSymlink: boolean;
  destinationPath: string;
  targetRootAbsPath: string;
  reservedDestinations: Set<string>;
  claimedWriteTargets: Map<string, ToolName>;
  repoRoot: string;
  resolveFileConflict:
    | ((conflictPath: string) => Promise<FileConflictResolution>)
    | undefined;
}): Promise<void> {
  const relativePath = path
    .relative(options.targetRootAbsPath, options.destinationPath)
    .split(path.sep)
    .join("/");

  if (options.reservedDestinations.has(relativePath)) {
    throw new Error(`Conflict detected: ${relativePath}`);
  }

  const repoRelPath = repoRelPathOf(options.repoRoot, options.destinationPath);
  if (
    !options.claimedWriteTargets.has(repoRelPath) &&
    (options.replacingSymlink || !fs.existsSync(options.destinationPath))
  ) {
    return;
  }

  if (!options.resolveFileConflict) {
    throw new Error(`Conflict detected: ${relativePath}`);
  }

  await options.resolveFileConflict(relativePath);
}

/**
 * Records the directories a write brings into existence, without creating them.
 *
 * Nothing has been written yet, so every planned file under one new directory
 * sees it as missing and names it again; the set keeps a single entry.
 */
function planOwnedParentDirectories(
  directoryPath: string,
  targetRootAbsPath: string,
  ownedDirectories: Set<string>,
  repoRoot: string,
): void {
  let currentPath = directoryPath;

  while (currentPath !== targetRootAbsPath && !fs.existsSync(currentPath)) {
    ownedDirectories.add(repoRelPathOf(repoRoot, currentPath));
    currentPath = path.dirname(currentPath);
  }
}

/**
 * Owns the missing parents of owned directories, so removing `.claude/skills`
 * also removes a `.claude` that only exists because Skul had to create it.
 */
function planMissingAncestorDirectories(
  ownedDirectories: Set<string>,
  repoRoot: string,
): void {
  for (const directory of ownedDirectories) {
    let parent = path.posix.dirname(directory);

    while (parent !== "." && !fs.existsSync(repoAbsPath(repoRoot, parent))) {
      ownedDirectories.add(parent);
      parent = path.posix.dirname(parent);
    }
  }
}

function listRelativeFiles(sourceDir: string, prefix = ""): string[] {
  const relativeFiles: string[] = [];

  for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
    assertNotSymlink(entry, sourceDir);

    const sourcePath = path.join(sourceDir, entry.name);
    const relativePath = prefix ? path.join(prefix, entry.name) : entry.name;

    if (entry.isDirectory()) {
      relativeFiles.push(...listRelativeFiles(sourcePath, relativePath));
      continue;
    }

    if (entry.isFile()) {
      relativeFiles.push(relativePath);
    }
  }

  return relativeFiles;
}
function assertNotSymlink(entry: fs.Dirent, parentDir: string): void {
  if (entry.isSymbolicLink()) {
    throw new Error(
      `Bundle contains a symlink which is not allowed: ${path.join(parentDir, entry.name)}`,
    );
  }
}

function isNativeSourcePath(
  toolName: ToolName,
  targetName: ToolTargetName,
  sourcePath: string,
): boolean {
  const nativePath = getToolDefinition(toolName)?.targets[targetName]?.path;
  return (
    !!nativePath &&
    (sourcePath === nativePath || sourcePath.startsWith(`${nativePath}/`))
  );
}

function readFilesIntoRecord(
  dir: string,
  prefix: string,
  result: Record<string, string>,
): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    assertNotSymlink(entry, dir);

    const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
    const fullPath = path.join(dir, entry.name);

    if (entry.isDirectory()) {
      readFilesIntoRecord(fullPath, relPath, result);
    } else if (entry.isFile()) {
      result[relPath] = fs.readFileSync(fullPath, "utf8");
    }
  }
}

async function planCanonicalTarget(options: {
  bundleDir: string;
  sourcePath: string;
  toolName: ToolName;
  targetName: ToolTargetName;
  repoRoot: string;
  toolPlan: PlannedToolWrites;
  claimedWriteTargets: Map<string, ToolName>;
  assertSafeWriteTarget?: (repoRelativePath: string) => void;
  resolveFileConflict:
    | ((conflictPath: string) => Promise<FileConflictResolution>)
    | undefined;
  itemSelectors?: BundleItemSelector[];
  pathLayout: ToolMaterializationLayout;
  disableModelInvocation?: boolean;
  resolvedBundleItemRefs?: ReadonlyMap<string, ResolvedBundleItemRef>;
}): Promise<void> {
  const reservedDestinations = new Set<string>();
  const plannedTargetPaths = new Map<string, string>();

  for (const item of listCanonicalTargetItems(options)) {
    const translated = translateCanonicalTargetItem({ ...options, item });
    for (const origRelPath of Object.keys(translated)) {
      assertUniqueTargetWritePath(
        plannedTargetPaths,
        remapTranslatedRepoRelPath(
          options.pathLayout,
          options.toolName,
          origRelPath,
        ),
      );
    }
    const targetRoot = resolveTranslatedTargetRoot({
      translated,
      pathLayout: options.pathLayout,
      toolName: options.toolName,
      targetName: options.targetName,
      repoRoot: options.repoRoot,
    });
    const itemResolveFileConflict =
      options.targetName === "skills"
        ? createTranslatedItemConflictResolver({
            translated,
            pathLayout: options.pathLayout,
            toolName: options.toolName,
            targetRoot,
            resolveFileConflict: options.resolveFileConflict,
          })
        : options.resolveFileConflict;

    await planTranslatedItemFiles({
      translated,
      pathLayout: options.pathLayout,
      toolName: options.toolName,
      repoRoot: options.repoRoot,
      toolPlan: options.toolPlan,
      reservedDestinations,
      claimedWriteTargets: options.claimedWriteTargets,
      assertSafeWriteTarget: options.assertSafeWriteTarget,
      resolveFileConflict: itemResolveFileConflict,
      targetRoot,
    });
  }
}

function resolveTranslatedTargetRoot(options: {
  translated: Record<string, string>;
  pathLayout: ToolMaterializationLayout;
  toolName: ToolName;
  targetName: ToolTargetName;
  repoRoot: string;
}): string {
  const candidateTargetNames: ToolTargetName[] =
    options.targetName === "skills"
      ? ["skills", "commands"]
      : [options.targetName];
  const translatedPaths = Object.keys(options.translated);
  const remappedPaths = translatedPaths.map((origRelPath) =>
    remapTranslatedRepoRelPath(
      options.pathLayout,
      options.toolName,
      origRelPath,
    ),
  );
  let declaredRoot: string | null = null;

  for (const targetName of candidateTargetNames) {
    const targetPath = options.pathLayout.resolveToolTargetPath(
      options.toolName,
      targetName,
      options.repoRoot,
    );

    if (targetPath === null) {
      continue;
    }

    const root = repoRelPathOf(options.repoRoot, targetPath);

    if (targetName === options.targetName) {
      assertRepoRelativeWritePath(root);
      declaredRoot = root;
    }

    if (remappedPaths.every((filePath) => filePath.startsWith(`${root}/`))) {
      assertRepoRelativeWritePath(root);
      return root;
    }
  }

  if (declaredRoot !== null) {
    throw new Error(
      `Cannot resolve a ${options.toolName} target directory for translated paths: ${translatedPaths.join(", ")}`,
    );
  }

  throw new Error(
    `Tool ${options.toolName} does not support ${options.targetName}`,
  );
}

function listCanonicalTargetItems(options: {
  bundleDir: string;
  sourcePath: string;
  targetName: ToolTargetName;
  itemSelectors?: BundleItemSelector[];
  resolvedBundleItemRefs?: ReadonlyMap<string, ResolvedBundleItemRef>;
}): CanonicalTargetItem[] {
  const sourceDir = path.join(options.bundleDir, options.sourcePath);
  const items = new Map<BundleItemSelector, CanonicalTargetItem>();

  if (fs.existsSync(sourceDir)) {
    assertBundleTargetDirectory(sourceDir, options.sourcePath);

    for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
      assertNotSymlink(entry, sourceDir);
      const item = localCanonicalTargetItem({
        entry,
        sourceDir,
        targetName: options.targetName,
      });

      if (!item || !isBundleItemSelectorSelected(options.itemSelectors, item)) {
        continue;
      }

      items.set(item.selector, item);
    }
  }

  for (const [selector, resolvedRef] of options.resolvedBundleItemRefs ?? []) {
    const item = resolvedCanonicalTargetItem({
      selector,
      targetName: options.targetName,
      resolvedRef,
    });

    if (!item || !isBundleItemSelectorSelected(options.itemSelectors, item)) {
      continue;
    }

    if (items.has(item.selector)) {
      throw new Error(
        `Bundle item reference conflicts with local bundle item: ${item.selector}`,
      );
    }

    items.set(item.selector, item);
  }

  if (
    !fs.existsSync(sourceDir) &&
    items.size === 0 &&
    isDirectoryTargetSelected(options.itemSelectors, options.targetName)
  ) {
    assertBundleTargetDirectory(sourceDir, options.sourcePath);
  }

  return Array.from(items.values()).sort((left, right) =>
    left.selector.localeCompare(right.selector),
  );
}

function isDirectoryTargetSelected(
  selectors: BundleItemSelector[] | undefined,
  targetName: ToolTargetName,
): boolean {
  return (
    !selectors ||
    selectors.some((selector) => selector.startsWith(`${targetName}/`))
  );
}

function localCanonicalTargetItem(options: {
  entry: fs.Dirent;
  sourceDir: string;
  targetName: ToolTargetName;
}): CanonicalTargetItem | undefined {
  if (options.targetName === "skills") {
    if (!options.entry.isDirectory()) {
      return undefined;
    }

    const itemName = options.entry.name;
    return {
      selector: `skills/${itemName}`,
      itemName,
      localPath: path.join(options.sourceDir, options.entry.name),
    };
  }

  if (options.targetName === "commands" || options.targetName === "agents") {
    if (!options.entry.isFile() || !options.entry.name.endsWith(".md")) {
      return undefined;
    }

    const itemName = stripKnownBundleItemExtension(options.entry.name);
    return {
      selector: `${options.targetName}/${itemName}`,
      itemName,
      localPath: path.join(options.sourceDir, options.entry.name),
    };
  }

  return undefined;
}

function resolvedCanonicalTargetItem(options: {
  selector: BundleItemSelector;
  targetName: ToolTargetName;
  resolvedRef: ResolvedBundleItemRef;
}): CanonicalTargetItem | undefined {
  const [targetName, itemName] = options.selector.split("/");

  if (targetName !== options.targetName || !itemName) {
    return undefined;
  }

  return {
    selector: options.selector,
    itemName,
    resolvedRef: options.resolvedRef,
  };
}

function isBundleItemSelectorSelected(
  selectors: BundleItemSelector[] | undefined,
  item: CanonicalTargetItem,
): boolean {
  return !selectors || selectors.includes(item.selector);
}

function translateCanonicalTargetItem(options: {
  item: CanonicalTargetItem;
  toolName: ToolName;
  targetName: ToolTargetName;
  disableModelInvocation?: boolean;
}): Record<string, string> {
  const translTool = toTranslationToolName(options.toolName);
  const sourcePath = options.item.resolvedRef?.path ?? options.item.localPath;

  if (!sourcePath) {
    throw new Error(`Bundle item has no source path: ${options.item.selector}`);
  }

  if (options.targetName === "skills") {
    const files: Record<string, string> = {};
    readFilesIntoRecord(sourcePath, "", files);
    const description = options.item.resolvedRef?.description;
    const disableModelInvocation =
      options.disableModelInvocation ||
      options.item.resolvedRef?.disableModelInvocation;
    return translateSkill({
      sourceTool: files["agents/openai.yaml"] ? "codex" : "claude",
      targetTool: translTool,
      files,
      options: {
        ...(options.item.resolvedRef ? { name: options.item.itemName } : {}),
        fallbackName: options.item.itemName,
        ...(description !== undefined ? { description } : {}),
        ...(disableModelInvocation ? { disableModelInvocation: true } : {}),
      },
    });
  }

  if (options.targetName === "commands") {
    return translateCommand({
      sourceTool: "claude",
      targetTool: translTool as Parameters<
        typeof translateCommand
      >[0]["targetTool"],
      source: fs.readFileSync(sourcePath, "utf8"),
      options: {
        name: options.item.itemName,
        ...(options.item.resolvedRef?.description !== undefined
          ? { description: options.item.resolvedRef.description }
          : {}),
      },
    });
  }

  if (options.targetName === "agents") {
    return translateAgent({
      sourceTool: sourcePath.endsWith(".toml") ? "codex" : "claude",
      targetTool: translTool as Parameters<
        typeof translateAgent
      >[0]["targetTool"],
      source: fs.readFileSync(sourcePath, "utf8"),
      options: options.item.resolvedRef
        ? {
            name: options.item.itemName,
            ...(options.item.resolvedRef.description !== undefined
              ? { description: options.item.resolvedRef.description }
              : {}),
          }
        : undefined,
    });
  }

  return {};
}

function readExistingRootInstructionBaseContent(
  repoRoot: string,
  repoRelPath: string,
): string | undefined {
  const targetPath = path.join(repoRoot, repoRelPath);

  if (!fs.existsSync(targetPath)) {
    return undefined;
  }

  return fs.readFileSync(targetPath, "utf8");
}

function previewCanonicalTargetWriteTargets(options: {
  bundleDir: string;
  sourcePath: string;
  toolName: ToolName;
  targetName: ToolTargetName;
  repoRoot: string;
  itemSelectors?: BundleItemSelector[];
  pathLayout: ToolMaterializationLayout;
  disableModelInvocation?: boolean;
  resolvedBundleItemRefs?: ReadonlyMap<string, ResolvedBundleItemRef>;
}): string[] {
  const writeTargets: string[] = [];
  const seenTargets = new Map<string, string>();

  for (const item of listCanonicalTargetItems(options)) {
    const translated = translateCanonicalTargetItem({ ...options, item });
    resolveTranslatedTargetRoot({
      translated,
      pathLayout: options.pathLayout,
      toolName: options.toolName,
      targetName: options.targetName,
      repoRoot: options.repoRoot,
    });
    for (const origRelPath of Object.keys(translated)) {
      const repoRelPath = remapTranslatedRepoRelPath(
        options.pathLayout,
        options.toolName,
        origRelPath,
      );
      assertUniqueTargetWritePath(seenTargets, repoRelPath);
      writeTargets.push(repoRelPath);
    }
  }

  return writeTargets;
}

function previewRootInstructionWriteTargets(options: {
  bundleDir: string;
  sourcePath: string;
  toolName: ToolName;
  targetName: ToolTargetName;
  repoRoot: string;
  pathLayout: ToolMaterializationLayout;
  resolvedBundleItemRefs?: ReadonlyMap<string, ResolvedBundleItemRef>;
}): string[] {
  if (options.targetName !== "root_instruction") {
    throw new Error(`Unsupported file target: ${options.targetName}`);
  }

  const expectedPath = resolveOptionalDirectoryTargetRoot({
    pathLayout: options.pathLayout,
    toolName: options.toolName,
    targetName: options.targetName,
    repoRoot: options.repoRoot,
  });

  if (expectedPath === null) {
    throw new Error(
      `Tool ${options.toolName} does not support ${options.targetName}`,
    );
  }

  return Object.keys(readTranslatedRootInstructionTargets(options)).map((p) => {
    const repoRelPath = remapTranslatedRepoRelPath(
      options.pathLayout,
      options.toolName,
      p,
    );

    if (repoRelPath !== expectedPath) {
      throw new Error(
        `Cannot write root instruction outside ${expectedPath}: ${repoRelPath}`,
      );
    }

    return repoRelPath;
  });
}

function resolveOptionalDirectoryTargetRoot(options: {
  pathLayout: ToolMaterializationLayout;
  toolName: ToolName;
  targetName: ToolTargetName;
  repoRoot: string;
}): string | null {
  const targetPath = options.pathLayout.resolveToolTargetPath(
    options.toolName,
    options.targetName,
    options.repoRoot,
  );

  if (!targetPath) {
    return null;
  }

  const repoRelPath = repoRelPathOf(options.repoRoot, targetPath);
  assertRepoRelativeWritePath(repoRelPath);
  return repoRelPath;
}

/**
 * Resolves one translated file into the tool's plan: where it lands, what it
 * will contain, and which directories Skul has to create to hold it.
 */
async function planTranslatedFile(options: {
  repoRelPath: string;
  content: string;
  repoRoot: string;
  toolName: ToolName;
  toolPlan: PlannedToolWrites;
  reservedDestinations: Set<string>;
  claimedWriteTargets: Map<string, ToolName>;
  assertSafeWriteTarget?: (repoRelativePath: string) => void;
  allowExistingFileOverwrite?: boolean;
  allowDuplicatePath?: boolean;
  /** False for a shared file Skul merges into but never owns. */
  ownsFile?: boolean;
  resolveFileConflict:
    | ((conflictPath: string) => Promise<FileConflictResolution>)
    | undefined;
  targetRoot: string;
}): Promise<void> {
  assertRepoRelativeWritePath(options.repoRelPath);

  const targetRoot = options.targetRoot;
  const targetRootAbsPath = repoAbsPath(options.repoRoot, targetRoot);
  const targetRootIsNew = !fs.existsSync(targetRootAbsPath);

  const currentRepoRelPath = options.repoRelPath;
  const currentAbsPath = repoAbsPath(options.repoRoot, currentRepoRelPath);

  if (options.reservedDestinations.has(currentRepoRelPath)) {
    throw new Error(`Conflict detected: ${currentRepoRelPath}`);
  }

  const claimedBy = options.claimedWriteTargets.get(currentRepoRelPath);
  if (
    claimedBy !== undefined &&
    claimedBy !== options.toolName &&
    options.allowExistingFileOverwrite !== true
  ) {
    options.reservedDestinations.add(currentRepoRelPath);
    if (options.ownsFile !== false) {
      options.toolPlan.ownedFiles.push(currentRepoRelPath);
    }
    return;
  }

  const symlinkAction = await planSymlinkConflict(
    options.repoRoot,
    currentAbsPath,
    options.toolPlan,
  );
  if (symlinkAction === "skip") return;
  const isTaken =
    options.claimedWriteTargets.has(currentRepoRelPath) ||
    (symlinkAction !== "replace" && fs.existsSync(currentAbsPath));

  if (isTaken && !options.allowExistingFileOverwrite) {
    if (!options.resolveFileConflict) {
      throw new Error(`Conflict detected: ${currentRepoRelPath}`);
    }

    const relWithinTarget =
      targetRoot === ""
        ? currentRepoRelPath
        : currentRepoRelPath.substring(targetRoot.length + 1);

    await options.resolveFileConflict(relWithinTarget);
  }

  planOwnedParentDirectories(
    path.dirname(currentAbsPath),
    targetRootAbsPath,
    options.toolPlan.ownedDirectories,
    options.repoRoot,
  );

  if (targetRoot !== "" && targetRootIsNew) {
    options.toolPlan.ownedDirectories.add(targetRoot);
  }

  options.assertSafeWriteTarget?.(currentRepoRelPath);
  options.toolPlan.writes.push({
    repoRelPath: currentRepoRelPath,
    content: options.content,
    toolName: options.toolName,
    ...(options.allowDuplicatePath ? { allowDuplicatePath: true } : {}),
  });
  options.reservedDestinations.add(currentRepoRelPath);
  options.claimedWriteTargets.set(currentRepoRelPath, options.toolName);

  if (options.ownsFile !== false) {
    options.toolPlan.ownedFiles.push(currentRepoRelPath);
  }
}

function assertBundleTargetDirectory(
  sourceDir: string,
  targetPath: string,
): void {
  if (!fs.existsSync(sourceDir)) {
    throw new Error(`Bundle target path does not exist: ${targetPath}`);
  }

  const stat = fs.lstatSync(sourceDir);

  if (stat.isSymbolicLink()) {
    throw new Error(`Bundle target path must not be a symlink: ${targetPath}`);
  }

  if (!stat.isDirectory()) {
    throw new Error(`Bundle target path must be a directory: ${targetPath}`);
  }
}

function ensureTrailingNewline(content: string): string {
  return content.endsWith("\n") ? content : `${content}\n`;
}

function assertBundleTargetFile(sourceFile: string, targetPath: string): void {
  if (!fs.existsSync(sourceFile)) {
    throw new Error(`Bundle target path does not exist: ${targetPath}`);
  }

  const stat = fs.lstatSync(sourceFile);

  if (stat.isSymbolicLink()) {
    throw new Error(`Bundle target path must not be a symlink: ${targetPath}`);
  }

  if (!stat.isFile()) {
    throw new Error(`Bundle target path must be a file: ${targetPath}`);
  }
}
