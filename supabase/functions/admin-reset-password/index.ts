import { createClient } from "jsr:@supabase/supabase-js@2";
import { corsHeaders } from "../_shared/cors.ts";
import { sendAppEmail } from "../_shared/emailDispatch.ts";

function generateTempPassword(len = 12): string {
  const upper = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  const lower = "abcdefghijkmnpqrstuvwxyz";
  const digits = "23456789";
  const special = "!@#$%";
  const all = upper + lower + digits + special;
  const pick = (set: string) => set[crypto.getRandomValues(new Uint8Array(1))[0] % set.length];
  const required = [pick(upper), pick(lower), pick(digits), pick(special)];
  const rest = Array.from(crypto.getRandomValues(new Uint8Array(Math.max(0, len - required.length))))
    .map((b) => all[b % all.length]);
  const chars = [...required, ...rest];
  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.getRandomValues(new Uint8Array(1))[0] % (i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join("");
}

async function sendResetEmail(opts: {
  toEmail: string;
  fullName: string;
  tempPassword: string;
  loginUrl: string;
  accountKind: "employee" | "client";
  loginHint?: string;
}) {
  const { toEmail, fullName, tempPassword, loginUrl, accountKind, loginHint } = opts;
  const portalLabel = accountKind === "employee" ? "staff account" : "client account";
  const html = `<!DOCTYPE html>
<html>
<body style="font-family:Inter,Arial,sans-serif;background:#f8fafc;margin:0;padding:40px 0;">
  <div style="max-width:560px;margin:0 auto;background:#fff;border-radius:16px;overflow:hidden;border:1px solid #e2e8f0;">
    <div style="background:#0f172a;padding:28px 32px;">
      <h1 style="color:#fff;font-size:20px;margin:0;">Password reset</h1>
      <p style="color:#94a3b8;font-size:14px;margin:6px 0 0;">Alphatek Nexus — ${portalLabel}</p>
    </div>
    <div style="padding:32px;">
      <p style="font-size:16px;color:#1e293b;margin:0 0 16px;">Hi ${fullName},</p>
      <p style="font-size:14px;color:#475569;line-height:1.6;margin:0 0 24px;">
        An administrator reset your password. Use the temporary password below to sign in, then change it immediately.
      </p>
      <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:20px;margin:0 0 24px;">
        <table style="width:100%;font-size:14px;border-collapse:collapse;">
          <tr><td style="color:#64748b;padding:6px 0;width:140px;">Email</td><td style="color:#0f172a;font-weight:600;">${toEmail}</td></tr>
          ${loginHint ? `<tr><td style="color:#64748b;padding:6px 0;">Login ID</td><td style="color:#0f172a;font-weight:600;font-family:monospace;">${loginHint}</td></tr>` : ""}
          <tr><td style="color:#64748b;padding:6px 0;">Temporary Password</td><td style="color:#0f172a;font-weight:600;font-family:monospace;">${tempPassword}</td></tr>
        </table>
      </div>
      <a href="${loginUrl}" style="display:inline-block;background:#059669;color:#fff;text-decoration:none;font-size:15px;font-weight:600;padding:12px 28px;border-radius:10px;">Sign in</a>
      <p style="font-size:13px;color:#b45309;background:#fef3c7;border:1px solid #fde68a;border-radius:8px;padding:10px 14px;margin:20px 0 0;">
        If you did not request this reset, contact support immediately.
      </p>
      <p style="font-size:13px;color:#94a3b8;margin:24px 0 0;border-top:1px solid #e2e8f0;padding-top:20px;">
        © ${new Date().getFullYear()} Alphatek Nexus.
      </p>
    </div>
  </div>
</body>
</html>`;

  return sendAppEmail({
    to: toEmail,
    subject: "Alphatek Nexus — Your temporary password",
    html,
    text: `Hi ${fullName}, your temporary password is ${tempPassword}. Sign in at ${loginUrl}`,
    purpose: "admin_password_reset",
  });
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 200, headers: corsHeaders });
  }

  try {
    const body = await req.json();
    const { targetUserId, accountKind, loginUrl } = body as {
      targetUserId?: string;
      accountKind?: "employee" | "client";
      loginUrl?: string;
    };

    if (!targetUserId) {
      return new Response(JSON.stringify({ error: "Target user ID is required" }), {
        status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const kind: "employee" | "client" = accountKind === "employee" ? "employee" : "client";
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY")!;

    const authHeader = req.headers.get("Authorization") || "";
    if (!authHeader.startsWith("Bearer ")) {
      return new Response(JSON.stringify({ error: "Missing auth token" }), {
        status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const userClient = createClient(supabaseUrl, anonKey, {
      global: { headers: { Authorization: authHeader } },
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const { data: { user }, error: userErr } = await userClient.auth.getUser();
    if (userErr || !user) {
      return new Response(JSON.stringify({ error: "Invalid or expired session" }), {
        status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const { data: callerProfile } = await userClient
      .from("profiles")
      .select("role")
      .eq("id", user.id)
      .maybeSingle();

    if (!callerProfile || callerProfile.role !== "admin") {
      return new Response(JSON.stringify({ error: "Only admins can reset passwords" }), {
        status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    if (user.id === targetUserId) {
      return new Response(JSON.stringify({ error: "Use account settings to change your own password" }), {
        status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const adminClient = createClient(supabaseUrl, serviceRoleKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });

    const { data: targetProfile } = await adminClient
      .from("profiles")
      .select("id, email, full_name")
      .eq("id", targetUserId)
      .maybeSingle();

    if (!targetProfile?.email) {
      return new Response(JSON.stringify({ error: "User not found" }), {
        status: 404, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    let loginHint: string | undefined;
    let resolvedLoginUrl = typeof loginUrl === "string" && loginUrl.trim()
      ? loginUrl.trim()
      : undefined;
    let employeeId: string | null = null;

    if (kind === "employee") {
      const { data: employee } = await adminClient
        .from("employees")
        .select("id, employee_number, full_name, email")
        .eq("user_id", targetUserId)
        .maybeSingle();

      if (!employee) {
        return new Response(JSON.stringify({ error: "No employee record linked to this user" }), {
          status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
        });
      }
      employeeId = employee.id;
      loginHint = employee.employee_number;

      if (!resolvedLoginUrl) {
        const { data: access } = await adminClient
          .from("app_access")
          .select("app_type, is_active")
          .eq("employee_id", employee.id)
          .maybeSingle();
        const isField = access?.app_type === "field" && access.is_active;
        // Relative paths are filled by the admin UI with origin; keep a safe fallback.
        resolvedLoginUrl = isField ? "/field.html" : "/employee.html";
      }
    } else if (!resolvedLoginUrl) {
      resolvedLoginUrl = "/";
    }

    const tempPassword = generateTempPassword(12);
    const { error: updateErr } = await adminClient.auth.admin.updateUserById(targetUserId, {
      password: tempPassword,
    });
    if (updateErr) {
      return new Response(JSON.stringify({ error: updateErr.message || "Failed to update password" }), {
        status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    if (employeeId) {
      await adminClient
        .from("employees")
        .update({ must_change_password: true, updated_at: new Date().toISOString() })
        .eq("id", employeeId);

      await adminClient.from("employee_activity_logs").insert({
        employee_id: employeeId,
        actor_id: user.id,
        action: "password_reset",
        description: "Administrator reset portal password and emailed temporary credentials",
        metadata: { email_to: targetProfile.email },
      });
    }

    await adminClient.from("admin_audit_log").insert({
      admin_id: user.id,
      target_user_id: targetUserId,
      action: "password_reset",
      details: { account_kind: kind, email: targetProfile.email },
    });

    const emailResult = await sendResetEmail({
      toEmail: targetProfile.email,
      fullName: targetProfile.full_name || "there",
      tempPassword,
      loginUrl: resolvedLoginUrl,
      accountKind: kind,
      loginHint,
    });

    return new Response(
      JSON.stringify({
        success: true,
        email_sent: emailResult.ok,
        email_message: emailResult.ok
          ? "Temporary password emailed to the user."
          : (emailResult.error || "Password updated, but email delivery failed."),
        // Only expose the temp password when email failed so HR can share it manually.
        temporary_password: emailResult.ok ? undefined : tempPassword,
      }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" } },
    );
  } catch (err) {
    console.error("admin-reset-password error:", err);
    return new Response(
      JSON.stringify({ error: err instanceof Error ? err.message : "Internal error" }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } },
    );
  }
});
