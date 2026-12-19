import { Suspense } from "react";
import type { Alert } from "@/domain/today";
import { todayAlerts, type TodayViewer } from "@/server/today";
import { TodayAlerts } from "./alerts";

/** Alerts are the slow part of Today. The rest of the page paints without waiting for them. */
export function AlertStream({ viewer, multiShop, alerts }: { viewer: TodayViewer; multiShop: boolean; alerts?: Promise<Alert[]> }) {
  return (
    <Suspense fallback={null}>
      <AlertBody viewer={viewer} multiShop={multiShop} alerts={alerts} />
    </Suspense>
  );
}

async function AlertBody({ viewer, multiShop, alerts }: { viewer: TodayViewer; multiShop: boolean; alerts?: Promise<Alert[]> }) {
  const list = alerts ? await alerts : await todayAlerts(viewer);
  if (!list.length) return null;
  return <TodayAlerts alerts={list} multiShop={multiShop} />;
}
