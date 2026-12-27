// Netlify Scheduled Function: runs due schedules and queued tasks every minute.
import { runMigrations, schedulerTick } from "../../server/dist/app.js";

process.env.WORKSPACE_ROOT ??= "/tmp/orbitmind";

export default async () => {
  await runMigrations();
  await schedulerTick({ awaitTasks: true });
};

export const config = { schedule: "* * * * *" };
