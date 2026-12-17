import fs from "node:fs";
import module from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = process.cwd();
const SUPABASE_CLIENT_PATH = path.resolve(ROOT, "app", "lib", "supabase.ts");
const OFFLINE_SUPABASE_STUB_URL = "rwandainventory-offline://supabase-stub";

let hooksRegistered = false;

function resolveCandidateFile(basePath) {
  const candidates = [
    basePath,
    `${basePath}.ts`,
    `${basePath}.tsx`,
    `${basePath}.mts`,
    `${basePath}.js`,
    `${basePath}.mjs`,
    path.join(basePath, "index.ts"),
    path.join(basePath, "index.tsx"),
    path.join(basePath, "index.js"),
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

/**
 * Registers synchronous Node ESM hooks for pure offline unit tests:
 * - Resolves `@/` tsconfig path aliases and extensionless TypeScript imports inside `app/`.
 * - Replaces `app/lib/supabase.ts` with a strict offline guard stub so unit tests never
 *   require Supabase environment variables or attempt network requests.
 */
export function registerOfflineTsTestLoader() {
  if (hooksRegistered) {
    return;
  }

  module.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === OFFLINE_SUPABASE_STUB_URL) {
        return { url: OFFLINE_SUPABASE_STUB_URL, shortCircuit: true };
      }

      let candidateBase = null;
      if (specifier.startsWith("@/")) {
        candidateBase = path.resolve(ROOT, specifier.slice(2));
      } else if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        context.parentURL?.startsWith("file:")
      ) {
        const parentDir = path.dirname(fileURLToPath(context.parentURL));
        candidateBase = path.resolve(parentDir, specifier);
      }

      if (candidateBase) {
        const resolvedFile = resolveCandidateFile(candidateBase);
        if (resolvedFile) {
          if (path.resolve(resolvedFile) === SUPABASE_CLIENT_PATH) {
            return { url: OFFLINE_SUPABASE_STUB_URL, shortCircuit: true };
          }
          return { url: pathToFileURL(resolvedFile).href, shortCircuit: true };
        }
      }

      return nextResolve(specifier, context);
    },

    load(url, context, nextLoad) {
      if (url === OFFLINE_SUPABASE_STUB_URL) {
        return {
          format: "module",
          shortCircuit: true,
          source: `
            const blocked = new Proxy(
              {},
              {
                get(_target, prop) {
                  throw new Error(
                    "OFFLINE TEST GUARD: supabase." + String(prop) + " must not be called in offline unit tests.",
                  );
                },
              },
            );
            export const supabase = blocked;
          `,
        };
      }

      return nextLoad(url, context);
    },
  });

  hooksRegistered = true;
}
