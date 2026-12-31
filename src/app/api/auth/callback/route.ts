import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { allowedSsoDomains, discoverOidc, exchangeCodeForToken, verifyIdToken } from "@/lib/oidc";
import { SESSION_COOKIE, createSessionToken, sessionCookieOptions } from "@/lib/session-token";

export const runtime = "nodejs";

export async function GET(request: Request) {
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const issuer = process.env.OIDC_ISSUER;
  const clientId = process.env.OIDC_CLIENT_ID;
  const clientSecret = process.env.OIDC_CLIENT_SECRET;
  const redirectUri = process.env.OIDC_REDIRECT_URI;
  if (!issuer || !clientId || !clientSecret || !redirectUri) return NextResponse.redirect(new URL("/?error=Single+sign-on+is+not+configured.", request.url));

  const stored = request.headers.get("cookie")?.split("; ").find((entry) => entry.startsWith("vynmesh_oidc="))?.slice("vynmesh_oidc=".length);
  const [expectedState, codeVerifier, nonce] = stored ? stored.split(":") : [undefined, undefined, undefined];
  if (!code || !state || !codeVerifier || !nonce || state !== expectedState) return NextResponse.redirect(new URL("/?error=Sign-in+could+not+be+verified.+Please+try+again.", request.url));

  const allowedDomains = allowedSsoDomains();
  if (allowedDomains.length === 0 && process.env.OIDC_ALLOW_ANY_DOMAIN !== "true") return NextResponse.redirect(new URL("/?error=Single+sign-on+needs+OIDC_ALLOWED_DOMAINS+to+be+configured.", request.url));

  try {
    const config = await discoverOidc(issuer);
    const idToken = await exchangeCodeForToken(config.token_endpoint, { code, clientId, clientSecret, redirectUri, codeVerifier });
    const claims = await verifyIdToken(idToken, issuer, clientId, config.jwks_uri, { nonce, allowedDomains });
    if (!claims.email) throw new Error("The identity provider did not share an email address. Ask your administrator to include the email scope.");
    const email = claims.email;
    const name = claims.name ?? email;

    const db = getDb();
    // Ids hash the full issuer + subject so distinct IdP users can never collide.
    const subjectId = `user-oidc-${createHash("sha256").update(`${issuer}\n${claims.sub}`).digest("base64url").slice(0, 32)}`;
    // Accounts created before this scheme used a truncated subject; reuse one only when it also owns this verified email.
    const legacyId = `user-${Buffer.from(claims.sub).toString("base64url").slice(0, 24)}`;
    const emailOwner = db.prepare("select id from users where lower(email) = lower(?)").get(email) as { id: string } | undefined;
    const userId = emailOwner?.id === legacyId ? legacyId : subjectId;
    if (emailOwner && emailOwner.id !== userId) throw new Error("An account with this email already exists. Ask an administrator to remove the local account before using single sign-on.");
    db.prepare("insert into users (id, email, display_name) values (?, ?, ?) on conflict (id) do update set email = excluded.email, display_name = excluded.display_name").run(userId, email, name);

    const workspaceId = "workspace-northstar";
    const memberCount = db.prepare("select count(*) as count from workspace_memberships where workspace_id = ?").get(workspaceId) as { count: number };
    const role = memberCount.count === 0 ? "owner" : process.env.OIDC_DEFAULT_ROLE === "analyst" ? "analyst" : "viewer";
    db.prepare("insert into workspace_memberships (workspace_id, user_id, role) values (?, ?, ?) on conflict (workspace_id, user_id) do nothing").run(workspaceId, userId, role);
    const membership = db.prepare("select is_blocked from workspace_memberships where workspace_id = ? and user_id = ?").get(workspaceId, userId) as { is_blocked: number } | undefined;
    if (!membership || membership.is_blocked) return NextResponse.redirect(new URL("/?error=Workspace+access+is+blocked.+Contact+an+administrator.", request.url));
    db.prepare("insert into audit_events (workspace_id, user_id, action, resource_type, resource_id, details) values (?, ?, ?, ?, ?, ?)").run(workspaceId, userId, "Signed in via SSO", "user", userId, JSON.stringify({ email }));

    const response = NextResponse.redirect(new URL("/", request.url));
    response.cookies.set(SESSION_COOKIE, createSessionToken(userId, workspaceId), sessionCookieOptions());
    response.cookies.delete("vynmesh_oidc");
    return response;
  } catch (error) {
    return NextResponse.redirect(new URL(`/?error=${encodeURIComponent(error instanceof Error ? error.message : "Sign-in failed.")}`, request.url));
  }
}
