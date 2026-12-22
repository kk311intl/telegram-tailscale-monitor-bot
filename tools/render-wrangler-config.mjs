// Builds wrangler.jsonc from wrangler.jsonc.example and environment variables,
// so a CI deployment never needs a committed deployment config.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const VAR_NAMES = ["ADMIN_USER_ID", "OFFLINE_AFTER", "BOT_LANGUAGE", "TIME_ZONE", "BOT_TITLE", "HIDDEN_TAGS", "GEOIP_ENABLED", "HEALTH_SERVICE", "TAILSCALE_TAILNET"];

export function renderWranglerConfig(example, env) {
  const config = structuredClone(example);
  const value = name => String(env[name] ?? "").trim();
  const required = name => {
    const result = value(name);
    if (!result) throw new Error(`${name} is required`);
    return result;
  };

  config.name = required("WORKER_NAME");
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(config.name)) throw new Error("WORKER_NAME is not a valid Worker name");
  const database = config.d1_databases?.find(item => item.binding === "STATUS_DB");
  if (!database) throw new Error("STATUS_DB binding is missing from the example");
  database.database_name = required("D1_DATABASE_NAME");
  database.database_id = required("D1_DATABASE_ID");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(database.database_id)) {
    throw new Error("D1_DATABASE_ID must be a D1 database UUID");
  }

  // Only variables that are set override the example; unset ones keep its defaults.
  for (const name of VAR_NAMES) {
    if (env[name] !== undefined && env[name] !== "") config.vars[name] = String(env[name]);
  }
  if (!/^[1-9]\d*$/.test(String(config.vars.ADMIN_USER_ID)) || !Number.isSafeInteger(Number(config.vars.ADMIN_USER_ID))) {
    throw new Error("ADMIN_USER_ID must be a numeric Telegram user ID");
  }
  return config;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [examplePath = "wrangler.jsonc.example", outputPath = "wrangler.jsonc"] = process.argv.slice(2);
  const config = renderWranglerConfig(JSON.parse(readFileSync(examplePath, "utf8")), process.env);
  writeFileSync(outputPath, `${JSON.stringify(config, null, 2)}\n`);
  console.log(`Wrote ${outputPath}`);
}
