# r2-webdav

[![Deploy to Cloudflare Workers](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/abersheeran/r2-webdav)

Use Cloudflare Workers to provide a WebDav interface for Cloudflare R2.

Currently the server advertises WebDAV Class 1 and Class 2 (LOCK/UNLOCK) support.

## Web interface

Open the Worker root in a browser and sign in with the same WebDAV credentials. The interface uses a dark theme. Select a moon before signing in to change the color of the root planet for this page session.

The Three.js view maps the current folder to a planet and its contents to satellites. Ringed planets are folders and rocky moons are files. A folder keeps its color, bands and rings when you enter it. Drag empty space to rotate, scroll to zoom or focus the canvas and use the arrow keys, plus, minus and Home. Click a satellite to select it, double-click to open it, or drag a file satellite onto a folder and confirm the move. The move button also offers other folders in the current directory and the parent directory. Click the planet to go up one level or upload at the root.

Use the list toggle for a compact view. Search covers the whole current directory in either view. Drop local files anywhere on the page after signing in to upload them into that directory. Uploads, moves and renames refuse to overwrite existing entries. Deleting a folder permanently deletes its contents.

Satellites orbit automatically, once every 48 seconds on the sign-in screen and every 72 seconds in the file view. Hover over a satellite or its label, focus a label with the keyboard or drag to hold the orbit still. The pause button stops all animation. Animation starts paused for reduced motion. Browsers without WebGL 2 get a static planet and the list view.

The page holds credentials in memory until sign-out or reload. Use HTTPS outside local development.

The UI uses the existing WebDAV methods and inherits the server's directory limit of 5,000 members. Downloads are buffered as browser blobs. For very large files use a dedicated WebDAV client.

## Usage

Change wrangler.toml to your own.

```toml
[[r2_buckets]]
binding = 'bucket' # <~ valid JavaScript variable name, don't change this
bucket_name = 'webdav'
```

Then use wrangler to deploy.

```bash
wrangler deploy

wrangler secret put USERNAME
wrangler secret put PASSWORD
```

## Development

Use Node.js 24, run `npm ci` and create a local, untracked `.dev.vars` file with your own development credentials.

```dotenv
USERNAME=local-user
PASSWORD=choose-a-local-password
```

Run `npm run dev` and open [localhost:8787](http://localhost:8787/). Local R2 storage is separate from the deployed bucket.

Wrangler runs `npm run build` on dev and deploy. It bundles `web/` into `dist/` and serves the assets through the [Workers Static Assets binding](https://developers.cloudflare.com/workers/static-assets/binding/). Worker-first routing serves the public sign-in page on `GET /` with an HTML Accept header and its assets on `/?ui=…`. Other paths remain available for authenticated WebDAV objects, including names like `app.js`.

With `wrangler`, you can run and deploy your Worker with the following commands:

```sh
# run your Worker in an ideal development workflow (with a local server, file watcher & more)
$ npm run dev

# deploy your Worker globally to the Cloudflare network (update your wrangler.toml file for configuration)
$ npm run deploy
```

## Test

Use [litmus](https://github.com/notroj/litmus) to test.

GitHub Actions runs the `basic`, `copymove`, `props`, and `locks` litmus suites against `wrangler dev --local`.
The `http` suite is currently excluded because local Workers runs still time out on the interim `Expect: 100-continue` response check.
