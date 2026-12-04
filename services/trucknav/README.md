# TruckNav local route service

Independent local test service using TruckNav's downloaded `graph.bin` /
`geometry.bin`. This is not part of the Coopanion extension.

## Data

Downloaded from TruckNav:

```text
D:\ATSETS\data\trucknav\ets2\roadnetwork\graph.bin
D:\ATSETS\data\trucknav\ets2\roadnetwork\geometry.bin
D:\ATSETS\data\trucknav\ats\roadnetwork\graph.bin
D:\ATSETS\data\trucknav\ats\roadnetwork\geometry.bin
```

## Run

```bat
cd D:\ATSETS\services\trucknav
node server.mjs
```

Default port `17890`.

## Test

```bat
curl http://127.0.0.1:17890/health
curl -X POST http://127.0.0.1:17890/route -H "content-type: application/json" -d "{\"game\":\"ets2\",\"start\":{\"x\":10070,\"y\":-9794},\"dest\":{\"x\":-18618,\"y\":-12202}}"
```

Coordinates are SCS game X/Y (ETS2 X/Z, ATS X/Y in the map data). The service
returns distance in km and a truncated path.

This is GPL-3.0 TruckNav graph data and is for local evaluation only.
