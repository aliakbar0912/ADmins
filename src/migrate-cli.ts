import { migrate } from "./migrate.js";
import { closePool } from "./db.js";

const ran = await migrate();
console.log(ran.length ? `applied: ${ran.join(", ")}` : "no pending migrations");
await closePool();
