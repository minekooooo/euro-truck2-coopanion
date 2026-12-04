import type { ConfigGroup } from 'cortico/core/types.ts';

export interface Ets2ConfigSection {
  enabled: boolean;
  /** ETS2 game root; used by the telemetry installer. */
  gameRoot: string;
  /** Install scs-telemetry.dll automatically on World start when it is missing. */
  autoInstallTelemetry: boolean;
  /** Absolute path of scs_sdk_dump.log; empty = auto-discover. */
  telemetryDumpPath: string;
  /** Announce entering a city geofence. */
  cityAnnounceEnabled: boolean;
  /** Learn city centres from job source/destination endpoints. */
  cityLearnEnabled: boolean;
  /** Default city geofence radius in metres. */
  cityRadiusM: number;
  /** Announce crossing a country border. */
  countryAnnounceEnabled: boolean;
  /** Announce destination distance/ETA while a job is active. */
  navAnnounceEnabled: boolean;
  /** Estimated Coo speech delay used to correct milestone distances. */
  navSpeechDelayS: number;
  /** Emit a fuel/progress update every N kilometres travelled. */
  navProgressEveryKm: number;
  /** Rest warning threshold in game minutes. */
  restAlertMinutes: number;
  /** Damage warning threshold, 0..1. */
  damageAlertRatio: number;
  /** Use the standalone local TruckNav route service. */
  navServiceEnabled: boolean;
  /** Show the map entry and start the map service. */
  mapUiEnabled: boolean;
  /** Load/show map visual data (PMTiles). */
  mapVisualEnabled: boolean;
  /** Allow local route/road-network features and their alerts. */
  routeDataEnabled: boolean;
  /** Stop the local map service after the game disconnects. */
  mapAutoStop: boolean;
  navServiceUrl: string;
  navOffRouteM: number;
  /** Learn company endpoints from pickup/delivery positions. */
  companyLearningEnabled: boolean;
  /** Welcome each truck once per game session when its engine starts. */
  vehicleWelcomeEnabled: boolean;
  /** Enable coach (bus_job) announcements. */
  coachAnnounceEnabled: boolean;
  /** Announce each coach stage departure/arrival and job end. */
  coachStageAnnounceEnabled: boolean;
  /** Announce the full coach route after accepting a job. */
  coachRouteBriefEnabled: boolean;
  /** Announce only when passenger satisfaction reaches 0. */
  coachSatisfactionAlertEnabled: boolean;
  pollMs: number;
  eventsEnabled: boolean;
  radarEnabled: boolean;
  speedingToleranceKmh: number;
  speedingCooldownS: number;
  lowFuelThreshold: number;
  accidentDamageDelta: number;
  cityArrivalDistanceM: number;
  radarRadiusM: number;
  radarCooldownS: number;
  radarMinSpeedKmh: number;
  radarWarnIntervalS: number;
}

export const ETS2_DEFAULTS: Ets2ConfigSection = {
  enabled: false,
  gameRoot: '',
  autoInstallTelemetry: false,
  telemetryDumpPath: '',
  cityAnnounceEnabled: true,
  cityLearnEnabled: true,
  cityRadiusM: 1500,
  countryAnnounceEnabled: true,
  navAnnounceEnabled: true,
  navSpeechDelayS: 8,
  navProgressEveryKm: 200,
  restAlertMinutes: 120,
  damageAlertRatio: 0.4,
  navServiceEnabled: true,
  mapUiEnabled: true,
  mapVisualEnabled: true,
  routeDataEnabled: true,
  mapAutoStop: true,
  navServiceUrl: 'http://127.0.0.1:17890',
  navOffRouteM: 250,
  companyLearningEnabled: true,
  vehicleWelcomeEnabled: true,
  coachAnnounceEnabled: true,
  coachStageAnnounceEnabled: true,
  coachRouteBriefEnabled: true,
  coachSatisfactionAlertEnabled: true,
  pollMs: 200,
  eventsEnabled: true,
  radarEnabled: true,
  speedingToleranceKmh: 5,
  speedingCooldownS: 25,
  lowFuelThreshold: 0.15,
  accidentDamageDelta: 0.002,
  cityArrivalDistanceM: 1200,
  radarRadiusM: 500,
  radarCooldownS: 120,
  radarMinSpeedKmh: 10,
  radarWarnIntervalS: 5,
};

export const ETS2_CONFIG_GROUP: ConfigGroup = {
  id: 'world:ets2-dafeiyu',
  owner: 'world:ets2-dafeiyu',
  schema: {
    type: 'object',
    title: '欧卡/美卡桌宠副驾',
    description: '读取 SCS 遥测，向 Coo 报告 ETS2 / ATS 的车况、事件和电子狗点位。',
    properties: {
      'worlds.ets2-dafeiyu.eventsEnabled': {
        type: 'boolean',
        title: '事件播报',
        description: '事故、超速、低油、罚款、收费站、任务、到城、过境。',
      },
      'worlds.ets2-dafeiyu.telemetryDumpPath': {
        type: 'string',
        title: '遥测事件日志路径（一般不用改）',
        description: '留空自动使用 %LOCALAPPDATA%\\cortico-ets2\\scs_sdk_dump.log；只有手动把日志放到别处时才需要填绝对路径。',
      },
      'worlds.ets2-dafeiyu.cityAnnounceEnabled': {
        type: 'boolean',
        title: '进入城市播报',
        description: '根据本地城市坐标，进入城市范围时交给桌宠播报。',
      },
      'worlds.ets2-dafeiyu.cityLearnEnabled': {
        type: 'boolean',
        title: '自动学习城市坐标',
        description: '接单时记录起点城市、送达时记录终点城市；只补空缺，不改手动记录。',
      },
      'worlds.ets2-dafeiyu.cityRadiusM': {
        type: 'integer',
        title: '城市范围半径（米）',
        description: '默认 1500 米；越小越不容易误报，但郊区可能进不了范围。',
        minimum: 200,
        maximum: 5000,
      },
      'worlds.ets2-dafeiyu.countryAnnounceEnabled': {
        type: 'boolean',
        title: '进出国家/州边境播报',
        description: '经过地图上的国家/州边境节点时，按行驶方向判断进入的国家或州并播报。',
      },
      'worlds.ets2-dafeiyu.navAnnounceEnabled': {
        type: 'boolean',
        title: '导航距离播报',
        description: '有任务时按游戏导航的剩余距离和时间播报。',
      },
      'worlds.ets2-dafeiyu.navSpeechDelayS': {
        type: 'integer',
        title: '导航播报延迟补偿（现实秒）',
        description: '按当前车速和游戏 local.scale 估算 Coo 播报时已经走过的距离，默认 8 现实秒；设为 0 可关闭修正。',
        minimum: 0,
        maximum: 60,
      },
      'worlds.ets2-dafeiyu.navProgressEveryKm': {
        type: 'integer',
        title: '每多少公里播报一次进度',
        description: '按已行驶距离触发，播报当前油量和剩余里程，并让 Coo 简短夸奖一句；默认 200。',
        minimum: 50,
        maximum: 1000,
      },
      'worlds.ets2-dafeiyu.restAlertMinutes': {
        type: 'integer',
        title: '休息提醒（游戏分钟）',
        description: '距离下次休息剩余多少游戏分钟时提醒一次；默认 120（2 小时）。',
        minimum: 15,
        maximum: 600,
      },
      'worlds.ets2-dafeiyu.damageAlertRatio': {
        type: 'number',
        title: '车辆受损提醒阈值',
        description: '车辆最大损伤超过该比例时提醒一次，并寻找前方维修站；默认 0.40。',
        minimum: 0.1,
        maximum: 0.95,
      },
      'worlds.ets2-dafeiyu.mapUiEnabled': {
        type: 'boolean',
        title: '显示地图页面',
        description: '在 Coopanion 中显示 TruckNav 地图入口，并按需启动本地地图服务。',
      },
      'worlds.ets2-dafeiyu.mapVisualEnabled': {
        type: 'boolean',
        title: '加载地图视觉数据',
        description: '允许地图页面加载 PMTiles 底图；关闭后只保留播报功能。',
      },
      'worlds.ets2-dafeiyu.routeDataEnabled': {
        type: 'boolean',
        title: '启用路网数据',
        description: '启用本地路线、偏航重算，以及加油/休息/车损的前方设施距离播报。',
      },
      'worlds.ets2-dafeiyu.navServiceEnabled': {
        type: 'boolean',
        title: '本地导航服务',
        description: '使用独立运行的 TruckNav 本地路线服务；关闭后只保留阶段一的游戏导航距离播报。',
      },
      'worlds.ets2-dafeiyu.mapAutoStop': {
        type: 'boolean',
        title: '游戏退出后关闭地图服务',
        description: '遥测断开约 30 秒后停止本地 TruckNav 服务，避免后台常驻。',
      },
      'worlds.ets2-dafeiyu.navServiceUrl': {
        type: 'string',
        title: '本地导航服务地址',
        description: '默认 http://127.0.0.1:17890，对应 D:\\ATSETS\\services\\trucknav。',
      },
      'worlds.ets2-dafeiyu.navOffRouteM': {
        type: 'integer',
        title: '偏航判定距离（米）',
        description: '车辆距本地路线超过该距离并持续 2 秒，才提示偏航并重新规划；默认 250 米。',
        minimum: 50,
        maximum: 1000,
      },
      'worlds.ets2-dafeiyu.companyLearningEnabled': {
        type: 'boolean',
        title: '公司坐标自学习',
        description: '接货和送达时用当前车辆位置修正该城市/公司的终点坐标，之后接单优先使用学习点。',
      },
      'worlds.ets2-dafeiyu.vehicleWelcomeEnabled': {
        type: 'boolean',
        title: '车辆启动欢迎',
        description: '每次进游戏后，每辆卡车第一次启动引擎时让 Coo 自己开场；同一辆车熄火再启动不会重复。',
      },
      'worlds.ets2-dafeiyu.coachAnnounceEnabled': {
        type: 'boolean',
        title: '客车播报',
        description: '读取 scs_direct_telemetry 的 bus_job，播报客运接单、分段、满意度和结束。',
      },
      'worlds.ets2-dafeiyu.coachStageAnnounceEnabled': {
        type: 'boolean',
        title: '客车分段/结束播报',
        description: '每段发车、到站、客运任务结束或取消时播报。',
      },
      'worlds.ets2-dafeiyu.coachRouteBriefEnabled': {
        type: 'boolean',
        title: '客车线路简报',
        description: '接单后播报完整线路：起点、每一站和终点。',
      },
      'worlds.ets2-dafeiyu.coachSatisfactionAlertEnabled': {
        type: 'boolean',
        title: '满意度归零提醒',
        description: '只在乘客满意度降到 0% 时播报一次。',
      },
      'worlds.ets2-dafeiyu.radarEnabled': {
        type: 'boolean',
        title: '电子狗',
        description: '接近已记录/预置的测速、收费站、称重点时提醒。',
      },
      'worlds.ets2-dafeiyu.pollMs': {
        type: 'integer',
        title: '遥测轮询间隔（毫秒）',
        description: '默认 200ms；100–2000。',
        minimum: 100,
        maximum: 2000,
        'x-hot': false,
      },
      'worlds.ets2-dafeiyu.speedingToleranceKmh': {
        type: 'integer',
        title: '超速容差（km/h）',
        description: '超过限速多少才提醒。',
        minimum: 1,
        maximum: 30,
      },
      'worlds.ets2-dafeiyu.speedingCooldownS': {
        type: 'integer',
        title: '超速提醒冷却（秒）',
        minimum: 10,
        maximum: 300,
      },
      'worlds.ets2-dafeiyu.lowFuelThreshold': {
        type: 'number',
        title: '低油阈值（0–1）',
        description: '唯一的低油提醒阈值，例如 0.15 = 15%。遥测读不到油量比例时，改为剩余油量低于 50 升提醒。',
        minimum: 0.05,
        maximum: 0.5,
      },
      'worlds.ets2-dafeiyu.accidentDamageDelta': {
        type: 'number',
        title: '事故车损跳变阈值',
        description: '例如 0.002 = 0.2 个百分点。',
        minimum: 0.0005,
        maximum: 0.1,
      },
      'worlds.ets2-dafeiyu.cityArrivalDistanceM': {
        type: 'integer',
        title: '到城提醒距离（米）',
        minimum: 200,
        maximum: 5000,
      },
      'worlds.ets2-dafeiyu.radarRadiusM': {
        type: 'integer',
        title: '电子狗默认半径（米）',
        minimum: 100,
        maximum: 3000,
      },
      'worlds.ets2-dafeiyu.radarCooldownS': {
        type: 'integer',
        title: '电子狗同点冷却（秒）',
        minimum: 15,
        maximum: 3600,
      },
      'worlds.ets2-dafeiyu.radarMinSpeedKmh': {
        type: 'integer',
        title: '电子狗最低触发车速（km/h）',
        minimum: 0,
        maximum: 80,
      },
    },
  },
};
