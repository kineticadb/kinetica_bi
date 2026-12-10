# Self-hosted address search (Photon)

The map's address search needs a geocoder: a service that turns typed text ("350 5th Ave", "Times Sq") into places with coordinates. The recommended one is **Photon 1.3.0**, an open-source geocoder built on OpenStreetMap data. It answers search-as-you-type queries, so the map can show suggestions while the user types.

What the app needs from it is a single URL. An admin enters it on **Settings > Address search** (provider "Self-hosted (Photon)"), presses **Test**, then **Save**. The app server is the only thing that talks to Photon; browsers never call it directly.

**Licence and attribution.** Photon's code is Apache-2.0. The data is OpenStreetMap, licensed under the ODbL, which requires the credit "© OpenStreetMap contributors". The app shows "Search data © OpenStreetMap contributors" (linked to https://www.openstreetmap.org/copyright) under every list of results, so nothing else is needed on your side.

This page builds a **New York State** index from scratch. Other regions work the same way with a different extract (see step 2). For the whole of the US, see "On a server" below.

## Requirements

- Docker.
- Measured for New York State on a 4-CPU / ~11 GB RAM Docker VM:
  - about **2 hours** in total, most of it the one-off Nominatim import;
  - peak **~7.5 GB RAM** during the import;
  - **~20 GB disk** for the import database, which can be removed afterwards;
  - **1.3 GB** for the live Photon index;
  - **~0.4 GB RAM** while serving.
- More cores and an SSD make the import faster. The longest step (address indexing) scales with `THREADS`.

## Build a New York index

Nominatim is used once, as Photon's import pipeline: it loads the OpenStreetMap extract into PostgreSQL, Photon exports it to a JSON dump, and Photon builds its own index from that dump. After that Nominatim is not needed.

Pick any password for the temporary import database and use it in steps 3 and 4 in place of `<import-db-password>`.

```bash
# 0. Images (digests as tested)
docker pull mediagis/nominatim:5.3.3      # sha256:168c30e20fbba0c2e8199fca7a8aa2640e8cc1a62f8b05b1958897796fdb38f1
docker pull eclipse-temurin:21-jre        # sha256:6685f53f44eb3e4878625c6995e05384066e9d400df2eb18fcc7888740492ec7

# 1. Network + volumes
docker network create kbi-geo
docker volume create kbi-geocoder-src     # the OpenStreetMap extract
docker volume create kbi-nominatim-db     # Nominatim's PostgreSQL (import only, ~20 GB)
docker volume create kbi-geocoder-data    # Photon jar, JSON dump and live index

# 2. Data: the New York extract and the Photon jar
#    Other regions: swap the Geofabrik URL (https://download.geofabrik.de/) and the file name in steps 3-4.
docker run --rm -v kbi-geocoder-src:/data alpine sh -c \
  'wget -q -U kinetica-bi-setup -O /data/new-york-latest.osm.pbf https://download.geofabrik.de/north-america/us/new-york-latest.osm.pbf'
docker run --rm -v kbi-geocoder-data:/photon alpine sh -c \
  'wget -q -O /photon/photon-1.3.0.jar https://github.com/komoot/photon/releases/download/1.3.0/photon-1.3.0.jar && sha256sum /photon/photon-1.3.0.jar'
#    expect a89707c0045e4807b2a1180e132e68e108d998709f48b6c94b98a6e281f571a5

# 3. Nominatim import (one-off, ~1.5 h for New York State)
#    The extract volume must NOT be mounted read-only (:ro): the image's start script changes its owner and stops on failure.
#    The POSTGRES_* overrides fit an ~11 GB machine; the image's defaults assume a much bigger one.
docker run -d --name kbi-nominatim --network kbi-geo --shm-size=1g \
  -e PBF_PATH=/nominatim/data/new-york-latest.osm.pbf \
  -e IMPORT_STYLE=full -e THREADS=4 -e NOMINATIM_PASSWORD=<import-db-password> \
  -e POSTGRES_SHARED_BUFFERS=1GB -e POSTGRES_MAINTENANCE_WORK_MEM=2GB \
  -e POSTGRES_AUTOVACUUM_WORK_MEM=512MB -e POSTGRES_EFFECTIVE_CACHE_SIZE=4GB \
  -v kbi-geocoder-src:/nominatim/data -v kbi-nominatim-db:/var/lib/postgresql/16/main \
  -p 127.0.0.1:8091:8080 mediagis/nominatim:5.3.3
#    wait until the import has finished:
#    docker logs kbi-nominatim 2>&1 | grep -q "ready to accept requests" && echo ready

# 4. Export Nominatim -> Photon JSON dump (a portable file you can copy to other servers)
docker run --rm --name kbi-photon-dump --network kbi-geo -v kbi-geocoder-data:/photon -w /photon eclipse-temurin:21-jre \
  java -jar photon-1.3.0.jar dump-nominatim-db -host kbi-nominatim -port 5432 -database nominatim \
    -user nominatim -password <import-db-password> -j 4 -export-file /photon/photon-dump-new-york.jsonl

# 5. Nominatim is no longer needed
docker stop kbi-nominatim

# 6. Build the Photon index from the dump (~20 min; deletes any existing index in -data-dir)
docker run --rm --name kbi-photon-import -v kbi-geocoder-data:/photon -w /photon eclipse-temurin:21-jre \
  java -Xmx4g -jar photon-1.3.0.jar import -j 4 -data-dir /photon -import-file /photon/photon-dump-new-york.jsonl

# 7. Serve. -listen-ip 0.0.0.0 is required inside Docker; publish on 127.0.0.1 only.
docker run -d --name kbi-geocoder --restart unless-stopped \
  -v kbi-geocoder-data:/photon -w /photon -p 127.0.0.1:2322:2322 eclipse-temurin:21-jre \
  java -Xmx2g -jar photon-1.3.0.jar serve -data-dir /photon -listen-ip 0.0.0.0 -listen-port 2322 -default-language en

# 8. Check (ready ~10 s after start)
curl -s http://127.0.0.1:2322/status
#    {"status":"Ok","import_date":"...","version":"1.3.0",...}
curl -s "http://127.0.0.1:2322/api?q=Times+Square&limit=1"
```

The import does not keep the index up to date with OpenStreetMap; see "Refresh" below.

## On a server

**Shortcut: reuse the dump.** The JSON dump from step 4 (`photon-dump-<region>.jsonl`, 3.6 GB for New York State; compress it with `zstd` for the transfer) plus `photon-1.3.0.jar` is all a server needs. Copy both into the `kbi-geocoder-data` volume and run only steps 6 and 7. No Nominatim or PostgreSQL is needed on the server.

**Whole US.** Skip the import entirely: GraphHopper publishes a ready-made Photon index for the US, `photon-db-usa-1.0-latest.tar.bz2` (10.7 GB compressed) at https://download1.graphhopper.com/public/. Unpack it into the Photon data dir and run step 7. Expect more disk and RAM than the New York figures above.

**Connect the app.**

1. Pick the URL the app *server* can reach:
   - App server running directly on the same host: `http://127.0.0.1:2322`.
   - App server in a container on the same Docker network as `kbi-geocoder`: `http://kbi-geocoder:2322` (connect both containers to one network, e.g. `docker network connect kbi-geo kbi-server`).
2. Sign in as a user with the **Manage settings** permission (Admin by default), open **Settings > Address search**, choose **Self-hosted (Photon)**, enter the URL, press **Test** (it should say "Connected. First result: ..."), then **Save**.
3. Turn on **Show address search** in each map widget's settings where you want the search box. It is off by default.

## Security

- **Never publish port 2322 to the internet or the LAN.** Photon has no authentication. Publish it on `127.0.0.1` (as in step 7) or keep it on a private Docker network.
- The app server is the only client. Browsers send searches to the app server, which forwards them to Photon; the Photon URL is never sent to the browser.
- The app sends the search text in a POST body and never writes it to its logs.

## Stop, refresh, remove

```bash
docker stop kbi-geocoder            # stop serving (the restart policy does not revive a manually stopped container)
docker start kbi-geocoder           # start again (ready in ~10 s)
docker restart kbi-geocoder
docker logs --tail 50 kbi-geocoder

# Free the ~20 GB import database once you no longer need to re-export (the JSON dump is kept):
docker rm kbi-nominatim && docker volume rm kbi-nominatim-db
# Optionally delete the JSON dump too (the live index keeps working):
docker run --rm -v kbi-geocoder-data:/photon alpine rm /photon/photon-dump-new-york.jsonl

# Remove everything:
docker rm -f kbi-geocoder kbi-nominatim
docker volume rm kbi-geocoder-data kbi-nominatim-db kbi-geocoder-src
docker network rm kbi-geo
docker rmi mediagis/nominatim:5.3.3 eclipse-temurin:21-jre
```

**Refresh.** Re-running `photon import` silently deletes the existing index, so build the new one next to the old one: run steps 2-6 into a new volume (for example `kbi-geocoder-data-2`), then stop `kbi-geocoder`, start a new serving container on the new volume, and remove the old volume once it works.

**Better landmark ranking (optional).** The import above does not load Wikipedia importance, so a well-known place can rank below a shop of the same name (e.g. "Empire Sta" lists a gift shop before the Empire State Building). Adding `-e IMPORT_WIKIPEDIA=true` to step 3 gives famous places a boost, at the cost of a larger download and a longer import.

## Public Nominatim (testing and demos only)

The Settings page also offers **Public Nominatim**, the free service run by the OpenStreetMap Foundation. It needs no setup, but its usage policy (https://operations.osmfoundation.org/policies/nominatim/) limits it, so the app:

- searches only when the user presses Enter (no suggestions while typing; the policy forbids autocomplete);
- sends at most about one search per second for the whole app server, and answers "busy" rather than queueing for long;
- caches results in memory for 24 hours;
- identifies itself with a generic User-Agent naming the app, with no personal details.

Typed text is sent to a third-party service, which the Settings page says when this provider is selected. Use a self-hosted Photon for anything beyond testing and demos.

## Troubleshooting

- **Connection reset on `curl http://127.0.0.1:2322/status`:** the serving container was started without `-listen-ip 0.0.0.0`, so Photon only listens inside the container. Recreate it with step 7.
- **Test on the Settings page fails but `curl` works:** the URL must be reachable from the app server, not from your browser. Check which of the URLs under "Connect the app" applies.
- **Docker Desktop only: `docker pull` hangs with no output.** The Desktop credential helper can block. Pull with an empty config: `mkdir -p /tmp/dcfg && echo '{}' > /tmp/dcfg/config.json && DOCKER_CONFIG=/tmp/dcfg docker pull <image>`.
