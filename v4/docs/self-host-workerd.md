# Self-host behind a proxy: the client address

Apotheke v4 counts sign-in attempts **per client address** (and per address *and* account). A Worker
is handed no peer address — `v4/src` reads no socket and `request.cf` exists only on Cloudflare — so
the address can only come from an HTTP header, and **an HTTP header is whatever the client sent**
unless something in front of the app rewrites it.

That something is your reverse proxy. This page states exactly what it must do, shows the two
configurations, and states what happens when it does neither. It is the operator half of plan D158
and D516.

## What the app reads

`src/auth/sign-in.ts:46-53`, `clientAddress()`:

1. `CF-Connecting-IP`, trimmed;
2. else the **first** hop of `X-Forwarded-For`;
3. else the empty string.

The value is never stored. The throttle keys its counter on `sha256(address)`'s first 32 hex digits —
or, for a plain IPv6 address, on `sha256(address's /64)`, so one IPv6 client with a whole prefix
cannot rotate through it (`src/session/throttle.ts:43-67`).

The limits it feeds (`RateLimiter::LIMITS`, `src/session/throttle.ts:25-30`):

| Counter | Limit | Keyed on |
|---|---|---|
| sign-in, every name | 30 / 15 min | the address |
| sign-in, one name | 10 / 15 min | the address **and** the name |
| registration | 5 / hour | the address |

## The requirement

> **Your proxy must set `CF-Connecting-IP` to the address it actually accepted the connection from,
> and it must not forward the client's own `X-Forwarded-For`.**

The first half gives every client its own budget. The second half is what makes that budget mean
something: without it, a client can send its own `CF-Connecting-IP` (or, with no proxy at all, its
own `X-Forwarded-For`) and pick a fresh bucket per request.

### nginx

```nginx
server {
    listen 443 ssl;
    server_name apotheke.example.com;

    # ... ssl_certificate / ssl_certificate_key ...

    location / {
        proxy_pass http://127.0.0.1:9091;

        # The two lines that matter: overwrite the address, and do not pass the client's list.
        proxy_set_header CF-Connecting-IP   $remote_addr;
        proxy_set_header X-Forwarded-For    "";

        # Needed for correct absolute URLs and the session cookie's Secure flag when you set
        # `trust_proxy` on (see "What trust_proxy does, and does not, cover").
        proxy_set_header Host              $host;
        proxy_set_header X-Forwarded-Proto $scheme;

        proxy_http_version 1.1;
        proxy_set_header Upgrade    $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_read_timeout 300s;
    }
}
```

`$remote_addr` is the peer nginx accepted — your client, or the load balancer in front of nginx if
you put one there; in that case it must be the balancer that asserts `CF-Connecting-IP` and nginx
must preserve it, so set this line **once**, at the hop that can see the real client.

`proxy_set_header X-Forwarded-For ""` replaces whatever the client sent with an empty value rather
than removing the header — nginx's `proxy_set_header` overrides, it does not delete. An empty value
is enough: `clientAddress()` only reads that header when `CF-Connecting-IP` is absent, and it never
is after the line above.

### Caddy

Caddy sets `X-Forwarded-For` itself by default, so the removal is explicit:

```caddy
apotheke.example.com {
	reverse_proxy 127.0.0.1:9091 {
		# The two lines that matter: overwrite the address, and drop the client's list.
		header_up CF-Connecting-IP {remote_host}
		header_up -X-Forwarded-For
	}
}
```

`{remote_host}` is the address Caddy accepted the connection from. `header_up -X-Forwarded-For`
**deletes** the header, including the one Caddy would otherwise add — which is exactly what this
contract wants: the app needs one asserted address, not a list of hops.

## Without the header: one bucket for everybody

Measured, not assumed (`v4/test/session/throttle-address.spec.ts`, and step *the client address* in
`scripts/selfhost-smoke.sh` on the built stack):

- a request carrying no address header keys its address counter on `""` — a **single** bucket shared
  by every client that reaches the app the same way;
- thirty failed sign-ins through that bucket refuse the thirty-first: `429`, `Retry-After: 900`,
  *"Too many attempts from this address – please wait 15 minutes and try again."*;
- and they refuse it **for everybody**, because it is one bucket. One client — or one misconfigured
  integration — can lock every user out of signing in for the next fifteen minutes, and nothing in
  the app can tell them apart.

Registration shares the same shape: five attempts per hour, one bucket, no header.

Two asserted addresses, by contrast, are two independent budgets: thirty failures from one do not
touch the other. That is the whole of the requirement above.

**Not observable on the skeleton image, and why.** `v4/docker/Dockerfile.stub` runs the Worker under
`wrangler dev`, and the dev server supplies an address itself — `cf-connecting-ip: 127.0.0.1`, the
loopback your request came from — for a request that carries none. Measured on the built stack: the
smoke step's third probe read the bucket for `127.0.0.1`, not for `""` (run 47594537324, compose job
145908366765). So on the skeleton every request has *some* address and nothing lands in the shared
bucket. The shared bucket is asserted where the runtime cannot supply the header, in
`v4/test/session/throttle-address.spec.ts`; a released image that terminates HTTP itself has no such
fallback, which is the case this page is written for.

## If the app is reachable without the proxy

Also stated plainly: v4 does **not** validate the header, parse a list out of it, or check that the
request came from a proxy. `CF-Connecting-IP: anything` is used as the key verbatim. So if port 9091
is reachable from the network the clients come from — published on `0.0.0.0`, or on a host firewall
that lets the LAN in — a client can choose its own bucket and the sign-in limits become advisory.

Publish the app on the loopback interface only when a proxy fronts it, and let the proxy be the only
listener: the compose files' `"9091:9091"` mapping publishes on every interface, and
`"127.0.0.1:9091:9091"` does not.

## What `trust_proxy` does, and does not, cover

`trust_proxy` (Settings → Security) is a **different** switch and does not gate the address:

- it gates `X-Forwarded-Proto`, which decides the session cookie's `Secure` flag and the scheme of
  absolute URLs in rendered pages (`src/session/cookie.ts:55-66`, `src/branding.ts:89-105`);
- it does **not** gate `CF-Connecting-IP` or `X-Forwarded-For`. The address path is the proxy's job
  in every configuration, as above.

So behind TLS termination, set `trust_proxy` on **and** configure the proxy as this page says. Setting
it does not make the address trustworthy, and leaving it off does not make the address untrustworthy.

## Verify it on your install

With the proxy in front and two machines (or one machine and one `curl` from elsewhere):

1. Fail a sign-in thirty times **from machine A**. Machine A now answers `429`.
2. Fail one sign-in **from machine B**. It answers `401 Wrong user name or password.` — not `429`.
   Two budgets.
3. Temporarily remove the `CF-Connecting-IP` line from the proxy and repeat step 2: machine B now
   answers `429` as well, because both are in the shared bucket. That is the failure this page exists
   to prevent; put the line back.

`POST /api/v1/session` and `POST /login` are the two surfaces that count; both take the same code
path, so either is a valid probe.

## Where this is asserted in the repository

| What | Where |
|---|---|
| Two asserted addresses are two buckets; none is the shared one; the shared one is one bucket for everybody | `v4/test/session/throttle-address.spec.ts` (three cases, through `auth_attempts`) |
| Two asserted addresses are two buckets, on the built stack | `scripts/selfhost-smoke.sh`, the *client address* step (the shared bucket is not reachable there — see above) |
| The reader itself (header order) | `v4/test/session/signin.spec.ts`, "the address the throttle keys on (D141)" |
