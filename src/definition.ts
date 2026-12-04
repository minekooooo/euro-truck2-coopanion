import { describeTools, type WorldDefinition } from 'cortico/world.ts';
import { ETS2_DEFAULTS, type Ets2ConfigSection } from './config.ts';
import {
  ETS2_WORLD_ID,
  Ets2World,
  TOOL_DECLS,
} from './world.ts';

const EVENT_DESCRIPTIONS = [
  ['ets2.connection', 'ETS2 遥测连接或断开。', 'ETS2 telemetry connected or disconnected.'],
  ['ets2.job-started', '接到新任务。', 'A new ETS2 job was started.'],
  ['ets2.job-delivered', '任务送达。', 'An ETS2 job was delivered.'],
  ['ets2.job-cancelled', '任务取消。', 'An ETS2 job was cancelled.'],
  ['ets2.speeding', '超过当前限速。', 'The truck is above the current speed limit.'],
  ['ets2.low-fuel', '油量低于阈值。', 'Fuel is below the configured threshold.'],
  ['ets2.accident', '检测到车损跳变/撞击。', 'A damage jump/accident was detected.'],
  ['ets2.fine', '收到罚款。', 'An ETS2 fine was reported.'],
  ['ets2.tollgate', '经过收费站。', 'The truck passed a tollgate.'],
  ['ets2.ferry', '上/下渡轮。', 'The job uses a ferry.'],
  ['ets2.train', '上/下火车。', 'The job uses a train.'],
  ['ets2.refuel', '加油。', 'The truck was refuelled.'],
  ['ets2.coach-started', '客运任务开始。', 'A coach job started.'],
  ['ets2.coach-route', '客运线路简报。', 'Coach route brief.'],
  ['ets2.coach-departed', '客运分段发车。', 'A coach stage departed.'],
  ['ets2.coach-arrived', '客运分段到站。', 'A coach stage arrived.'],
  ['ets2.coach-satisfaction', '乘客满意度降到 0。', 'Coach passenger satisfaction reached zero.'],
  ['ets2.coach-finished', '客运任务完成。', 'Coach job finished.'],
  ['ets2.coach-cancelled', '客运任务取消。', 'Coach job cancelled.'],
  ['ets2.radar', '电子狗提醒。', 'A stored radar/POI point is ahead.'],
  ['ets2.city-entered', '进入本地城市范围。', 'The truck entered a recorded city geofence.'],
  ['ets2.country-entered', '越过国家边境。', 'The truck crossed a country border.'],
  ['ets2.state-entered', '越过美国州界。', 'The truck crossed a US state border.'],
  ['ets2.navigation', '导航距离/预计时间播报。', 'A navigation distance/ETA update.'],
  ['ets2.route-brief', '货物装载后的沿途路线简报。', 'A post-loading route brief with cities, landmarks, fuel and tolls.'],
  ['ets2.vehicle-welcome', '进入游戏后启动引擎。', 'The engine was started for this game session.'],
  ['ets2.nav-offroute', '车辆偏离本地路线。', 'The truck deviated from the local route.'],
  ['ets2.fuel-alert', '低油量，附前方加油站距离。', 'Low fuel with the next fuel station distance.'],
  ['ets2.rest-alert', '休息时间不足，附前方停车/休息区距离。', 'Rest time is low, with the next parking/rest area distance.'],
  ['ets2.damage-alert', '车辆受损超过阈值，附前方维修站距离。', 'Truck damage is high, with the next repair station distance.'],
  ['ets2.landmark', '车辆接近景点或观景点。', 'The truck is near a landmark or viewpoint.'],
] as const;

export const ETS2_DEFINITION: WorldDefinition<Ets2ConfigSection> = {
  id: ETS2_WORLD_ID,
  label: '欧卡/美卡桌宠副驾',
  defaults: () => ({ ...ETS2_DEFAULTS }),
  create: (ctx) =>
    new Ets2World({
      cfg: ctx.cfg,
      dataDir: ctx.dataDir,
      timezone: ctx.timezone,
      persist: (patch) => ctx.persist(patch),
    }),
  describe: {
    tools: describeTools(TOOL_DECLS, {
      ets2_status: {
        zh: '读取当前 ETS2 / ATS 车况、任务和电子狗状态。',
        en: 'Reads the current ETS2 / ATS truck, job and radar status.',
      },
      ets2_recent_events: {
        zh: '返回最近的 ETS2 / ATS 事件。',
        en: 'Returns recent ETS2 / ATS events.',
      },
      ets2_radar_points: {
        zh: '列出最近的测速/收费站/称重点。',
        en: 'Lists the nearest radar/POI points.',
      },
      ets2_ahead: {
        zh: '查询当前路线前方的加油站、停车/休息区、维修站和收费站。',
        en: 'Lists fuel, parking/rest, service and toll facilities ahead on the current route.',
      },
      ets2_record_radar: {
        zh: '把卡车当前位置记成电子狗点位。',
        en: 'Records the truck’s current position as a radar point.',
      },
      ets2_install_telemetry: {
        zh: '下载并安装/修复 ETS2 / ATS 的 scs-telemetry.dll。',
        en: 'Downloads and installs/repairs the ETS2 / ATS scs-telemetry.dll.',
      },
      ets2_cities: {
        zh: '列出本地城市记录和当前所在城市。',
        en: 'Lists local city records and the current city.',
      },
      ets2_record_city: {
        zh: '把卡车当前位置记录成城市范围。',
        en: 'Records the truck’s current position as a city geofence.',
      },
    }),
    events: EVENT_DESCRIPTIONS.map(([type, zh, en]) => ({
      type,
      description: { zh, en },
    })),
  },
};
