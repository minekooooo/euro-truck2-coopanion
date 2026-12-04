import proj4 from 'proj4';

const EARTH_RADIUS = 6370997;
const DEG_LEN = (EARTH_RADIUS * Math.PI) / 180;

const ETS2_PROJ = '+proj=lcc +lat_1=37 +lat_2=65 +lat_0=50 +lon_0=15 +R=6370997';
const ETS2_OFFSET = [16660, 4150] as const;
const ETS2_FACTOR = [-0.000171570875, 0.0001729241463] as const;
const ets2 = proj4(ETS2_PROJ);

const ATS_PROJ = '+proj=lcc +lat_1=33 +lat_2=45 +lat_0=39 +lon_0=-96 +x_0=0 +y_0=0 +R=6370997';
const ATS_FACTOR = [-0.00017706234, 0.000176689948] as const;
const ats = proj4(ATS_PROJ);

export interface GamePoint {
  x: number;
  z: number;
}

/** Real WGS84 → SCS game X/Z for the selected game. */
export function geoToGame(game: 'ets2' | 'ats', lng: number, lat: number): GamePoint {
  if (game === 'ats') {
    const projected = ats.forward([lng, lat]);
    return {
      x: projected[0]! / (ATS_FACTOR[1] * DEG_LEN),
      z: projected[1]! / (ATS_FACTOR[0] * DEG_LEN),
    };
  }

  const projected = ets2.forward([lng, lat]);
  let x = projected[0]! / (ETS2_FACTOR[1] * DEG_LEN);
  let y = projected[1]! / (ETS2_FACTOR[0] * DEG_LEN);
  let gameX = x + ETS2_OFFSET[0];
  let gameZ = y + ETS2_OFFSET[1];
  const ukScale = 0.75;
  const calais = [-31100, -5500] as const;
  // The 0.75 UK map scale only applies to the UK/Ireland block. Iceland is
  // farther north-west but is stored at normal scale; without the lower bound
  // its coordinates get incorrectly shrunk into the North Atlantic.
  if (gameX < calais[0] && gameZ < calais[1] && gameZ > -70000) {
    x = x / ukScale - calais[0] / 2;
    y = y / ukScale - calais[1] / 2;
    gameX = x + ETS2_OFFSET[0];
    gameZ = y + ETS2_OFFSET[1];
  }
  return { x: gameX, z: gameZ };
}
