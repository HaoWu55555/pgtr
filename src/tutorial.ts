/**
 * `pgtr tutorial`: time travel on a real throwaway database, one command at a time. Each pgtr command
 * shown is run as shown, by this same CLI; after each step the data is checked, so the tutorial fails
 * rather than claim something that didn't happen. It lives in a project of its own and touches nothing else.
 */

import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";

import { daemon, ensureDaemon, reloadDaemon } from "./client.ts";
import { freePort, pgQuery } from "./guest.ts";
import { dropJournal } from "./journal.ts";
import * as ops from "./ops.ts";
import { OS_LAYER, RUNS, imageNames, imagesDir, readRegistry, requireDb, updateRegistry } from "./store.ts";
import { confirm, fail, localTime, log, onInterrupt, run, sleep } from "./util.ts";

const PROJECT = "pgtr-tutorial";
const DB = "tutorial-shop";
const CLI = join(dirname(fileURLToPath(import.meta.url)), "cli.ts");

const color = process.stdout.isTTY === true;
const bold = (s: string) => (color ? `\x1b[1m${s}\x1b[0m` : s);
const dim = (s: string) => (color ? `\x1b[2m${s}\x1b[0m` : s);
const cyan = (s: string) => (color ? `\x1b[36m${s}\x1b[0m` : s);

/** A command as typed: words with spaces get quotes. */
export const shown = (args: string[]) => ["pgtr", ...args.map((a) => (/^[\w./:@=-]+$/.test(a) ? a : `"${a}"`))].join(" ");

/** Rows as a small aligned table. */
export const table = (rows: Record<string, unknown>[]): string => {
  if (!rows.length) return "  (no rows)";
  const columns = Object.keys(rows[0]!);
  const lines = [columns, ...rows.map((r) => columns.map((c) => String(r[c] ?? "")))];
  const widths = columns.map((_, i) => Math.max(...lines.map((l) => l[i]!.length)));
  return lines.map((l) => `  ${l.map((v, i) => v.padEnd(widths[i]!)).join("  ")}`.trimEnd()).join("\n");
};

/**
 * A whole second (what `--to` takes) with everything committed by `now` before it, and time to spare
 * on both sides for a guest's clock that is a little off.
 */
export const secondAfter = (now: number) => new Date(Math.ceil(now / 1000) * 1000 + 1000);

/** What an earlier tutorial left: its databases and images. */
const leftBehind = () => ({
  dbs: Object.values(readRegistry())
    .filter((d) => d.project === PROJECT)
    .map((d) => d.name),
  images: imageNames(PROJECT),
});

const remove = async ({ dbs, images }: ReturnType<typeof leftBehind>) => {
  const stopped: string[] = [];
  if (dbs.length) {
    await ensureDaemon();
    await daemon("/reload");
  }
  for (const name of dbs) {
    await daemon(`/stop?id=${name}`);
    await updateRegistry((now) => void delete now[name]);
    await dropJournal(name);
    stopped.push(join(RUNS, name));
  }
  await reloadDaemon();
  // A stopped guest's folder, which doctor would call a leftover once its database is gone.
  for (const folder of stopped) await rm(folder, { recursive: true, force: true });
  for (const image of images) await ops.deleteImage(PROJECT, image);
  // Without its images the project is an empty folder that would still show up in the browser view.
  if (!imageNames(PROJECT).length) await rm(dirname(imagesDir(PROJECT)), { recursive: true, force: true });
};

/** Asks, then deletes; true when nothing is left. */
const offerRemoval = async (question: string, yes: boolean) => {
  const left = leftBehind();
  if (!left.dbs.length && !left.images.length) return true;
  const what = [left.dbs.length ? `database ${left.dbs.join(", ")}` : "", left.images.length ? `images ${left.images.join(", ")}` : ""];
  if (!(await confirm(`${question} (${what.filter(Boolean).join("; ")})`, yes))) return false;
  await remove(left);
  return true;
};

export const cleanTutorial = async (yes: boolean) => {
  const { dbs, images } = leftBehind();
  if (!dbs.length && !images.length) return log("nothing left of the tutorial");
  log((await offerRemoval("Delete the tutorial's data?", yes)) ? "deleted the tutorial's data" : "nothing changed");
};

export const tutorial = async (yes: boolean) => {
  if (!yes && !process.stdin.isTTY) fail("the tutorial is interactive — run it in a terminal, or with --yes to run it through and delete its data");
  if (!existsSync(OS_LAYER)) fail("no OS layer yet — run pgtr setup once, then pgtr tutorial");
  const other = readRegistry()[DB];
  if (other && other.project !== PROJECT) fail(`project '${other.project}' has a database called '${DB}', the name the tutorial uses`);
  if (!(await offerRemoval("An earlier tutorial's data is still here. Delete it and start again?", yes))) return log("nothing changed");

  /** Enter goes on; q (or Ctrl-D) leaves. Ctrl-C is an interrupt, as everywhere else. */
  const next = async (prompt: string): Promise<boolean> => {
    if (yes) return true;
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    rl.on("SIGINT", () => process.kill(process.pid, "SIGINT"));
    const closed = new Promise<string>((resolve) => rl.once("close", () => resolve("q")));
    const answer = await Promise.race([rl.question(dim(`  ${prompt}, q to leave › `)).catch(() => "q"), closed]);
    rl.close();
    return answer.trim().toLowerCase() !== "q";
  };

  class Left extends Error {}
  let step = 0;
  const chapter = (title: string, text: string) => log(`\n${bold(`${++step}/6  ${title}`)}\n\n${text.replace(/^/gm, "  ")}\n`);

  const pgtr = async (...args: string[]) => {
    log(`  ${cyan(`$ ${shown(args)}`)}`);
    if (!(await next("Enter runs it"))) throw new Left();
    const child = run([process.execPath, CLI, ...args], { env: { PGTR_PROJECT: PROJECT } });
    // Ctrl-C reaches the command too; it undoes its half-done work before this process ends.
    const unregister = onInterrupt(() => child);
    try {
      await child;
    } catch {
      fail("\nthat step failed (its message is above) — pgtr tutorial starts again, pgtr tutorial clean deletes its data");
    } finally {
      unregister();
    }
    log();
  };
  const query = <T = Record<string, unknown>>(sql: string) => pgQuery<T>(requireDb(DB).port, "shop", "shop", sql, 120);
  const sql = async (text: string) => {
    log(`  ${cyan(`sql> ${text.replace(/\n/g, "\n     ")}`)}`);
    if (!(await next("Enter runs it"))) throw new Left();
    await query(text);
    log();
  };
  /** Shows a table as it is now. */
  const show = async (text: string) => {
    log(dim(`  sql> ${text}`));
    log(`${table(await query(text))}\n`);
  };
  const orders = async () => (await query<{ n: number }>("select count(*)::int as n from orders"))[0]!.n;
  const hasEmail = async () =>
    (await query("select 1 from information_schema.columns where table_schema = 'public' and table_name = 'customers' and column_name = 'email'")).length === 1;
  const expect = (ok: boolean, what: string) => {
    if (!ok) fail(`the tutorial expected ${what}, and it isn't so. That's a bug in pgtr: please report it with the output above`);
  };

  log(`${bold("pgtr tutorial: break a database, and go back in time")}

  Everything here is real: a small Postgres of its own in the project '${PROJECT}'. Your other
  databases aren't touched, and at the end you can delete all of it.`);

  try {
    chapter("A database", "A small shop, on a free port. Time travel is on by default. This starts it a few times, so it takes a little while.");
    await pgtr("new", DB, "--port", String(await freePort()), "--user", "shop", "--db", "shop");
    await query(`
      create table customers (id int primary key, name text not null, email text not null);
      create table orders (id int primary key, customer_id int not null references customers, item text not null);
      insert into customers values (1, 'Ada', 'ada@example.com'), (2, 'Grace', 'grace@example.com'), (3, 'Edgar', 'edgar@example.com');
      insert into orders values (1, 1, 'keyboard'), (2, 2, 'compass'), (3, 3, 'notebook')`);
    log("  The tutorial put three customers and three orders in it:\n");
    await show("select * from customers order by id");

    chapter("A mark before something risky", "A mark names this exact moment. It costs nothing, so set one before every migration.");
    await pgtr("mark", DB, "before migrate");
    log("  Now a migration with a mistake in it:\n");
    await sql("alter table customers drop column email");
    await show("select * from customers order by id");
    expect(!(await hasEmail()), "the email column to be gone");
    log("  Every email address is gone. What exactly did the migration change?\n");
    await pgtr("diff", DB, "--to-mark", "before migrate");

    chapter(
      "Back to the mark",
      "A restore builds a new image as the database was at the mark, and leaves the current one as it is.\n--checkout then serves the new one, on the same port.",
    );
    await pgtr("restore", DB, "--to-mark", "before migrate", "--as", "migration-undone", "--checkout");
    log(dim("  (the next query starts the restored database, which takes a few seconds)"));
    await show("select * from customers order by id");
    expect(await hasEmail(), "the email column to be back");
    log("  The email addresses are back.");

    chapter("Back to any second", "Nobody sets a mark before an accident. Two more orders come in, and then somebody forgets a where:");
    await sql("insert into orders values (4, 1, 'telescope'), (5, 2, 'logbook')");
    expect((await orders()) === 5, "five orders");
    const good = secondAfter(Date.now());
    await sleep(good.getTime() + 1500 - Date.now());
    await sql("delete from orders");
    await show("select count(*) as orders from orders");
    log(`  At ${localTime(good).slice(11)} all five orders were still there, so go back to that second.\n  (Times like "20 min ago" work too.)\n`);
    await pgtr("restore", DB, "--to", localTime(good), "--as", "orders-back", "--checkout");
    await show("select * from orders order by id");
    expect((await orders()) === 5, "all five orders to be back");
    log("  All five, with the two that no mark covered.");

    chapter("Undo the undo", "Restores never overwrite anything, so the image from before is still there. `db back` switches to it:");
    await pgtr("db", "back", DB);
    await show("select count(*) as orders from orders");
    expect((await orders()) === 0, "the emptied orders table");
    log("  That's the database with the accident in it. Once more switches forward again:\n");
    await pgtr("db", "back", DB);
    await show("select count(*) as orders from orders");
    expect((await orders()) === 5, "all five orders");

    chapter("The whole story", "Every image the database served, how far back each can be restored, and the mark.");
    await pgtr("history", DB);
    const page = `http://127.0.0.1:${process.env.PGTR_UI_PORT ?? 7433}/#/time/${PROJECT}/${DB}`;
    log(`  The browser view draws the same as a timeline you click to restore:\n  ${page}\n`);
    if (!yes && (await confirm("  Open it?", false))) await run(["open", page], { allowFailure: true, quiet: true });

    log(`
  ${bold("That's time travel.")} On a database of your own:

    pgtr new app-dev --port 5432
    pgtr mark app-dev "before migrate"
    pgtr restore app-dev --to-mark "before migrate" --checkout
    pgtr restore app-dev --to "20 min ago" --checkout

  To play on with this one first: export PGTR_PROJECT=${PROJECT} in another terminal, and
  connect to ${ops.urlOf(requireDb(DB))}
`);
  } catch (error) {
    if (!(error instanceof Left)) throw error;
    log();
  }
  const gone = await offerRemoval("Delete the tutorial's data now?", yes);
  log(gone ? "nothing of the tutorial is left" : "kept — pgtr tutorial clean deletes it");
};
