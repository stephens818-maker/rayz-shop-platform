import { Suspense } from "react";
import { todayAlerts, type TodayViewer } from "@/server/today";
import { TodayAlerts } from "./alerts";

/** Alerts are the slow part of Today. The rest of the page paints without waiting for them. */
export function AlertStream({ viewer, multiShop }: { viewer: TodayViewer; multiShop: boolean }) {
  return (
    <Suspense fallback={null}>
      <AlertBody viewer={viewer} multiShop={multiShop} />
    </Suspense>
  );
}

async function AlertBody({ viewer, multiShop }: { viewer: TodayViewer; multiShop: boolean }) {
  const alerts = await todayAlerts(viewer);
  if (!alerts.length) return null;
  return <TodayAlerts alerts={alerts} multiShop={multiShop} />;
}
