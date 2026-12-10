#!/usr/bin/env node
import { readFile } from "node:fs/promises"

const REQUIRED_BINDINGS = ["MEAL_PLANNING_DB", "APP_DB"]
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export function readD1Bindings(config) {
  const lines = config.split(/\r?\n/)
  const entries = []
  for (let index = 0; index < lines.length; index++) {
    if (lines[index].trim() !== "[[d1_databases]]") continue
    const block = []
    for (index++; index < lines.length && !/^\s*\[/.test(lines[index]); index++) block.push(lines[index])
    const text = block.join("\n")
    const binding = text.match(/^binding\s*=\s*["']([^"']+)["']/m)?.[1]
    const databaseId = text.match(/^database_id\s*=\s*["']([^"']+)["']/m)?.[1]
    entries.push({ binding, databaseId })
    index--
  }
  return entries
}

export function validateD1Bindings(config) {
  const bindings = readD1Bindings(config)
  const errors = []
  for (const name of REQUIRED_BINDINGS) {
    const matches = bindings.filter((entry) => entry.binding === name)
    if (matches.length !== 1) {
      errors.push(`Expected exactly one [[d1_databases]] entry for ${name}; found ${matches.length}.`)
      continue
    }
    const id = matches[0].databaseId
    if (!id || !UUID.test(id) || /^0+$/.test(id.replaceAll("-", ""))) {
      errors.push(`${name} has no provisioned database_id. Set its real Cloudflare D1 UUID in wrangler.prod.toml.`)
    }
  }
  return errors
}

async function main() {
  const configPath = process.argv[2] ?? "wrangler.prod.toml"
  const errors = validateD1Bindings(await readFile(configPath, "utf8"))
  if (errors.length) {
    for (const error of errors) console.error(`ERROR: ${error}`)
    process.exitCode = 1
    return
  }
  console.log(`Production D1 binding IDs are configured in ${configPath}.`)
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) await main()
