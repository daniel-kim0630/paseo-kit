// Lets `node --test` run the plugin's TypeScript as it is: Node strips the types, and this hook
// resolves the extensionless relative imports the bundler accepts (`./contracts.shared`).
import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (!specifier.startsWith(".") || /\.(?:[cm]?[jt]s|[jt]sx|json)$/.test(specifier)) {
      return nextResolve(specifier, context);
    }
    try {
      return nextResolve(`${specifier}.ts`, context);
    } catch {
      return nextResolve(specifier, context);
    }
  },
});
