import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { z } from "npm:zod@3.23.8";
import { corsHeaders as baseCorsHeaders } from "npm:@supabase/supabase-js@2/cors";

const corsHeaders = {
  ...baseCorsHeaders,
  "Access-Control-Allow-Headers": `${baseCorsHeaders["Access-Control-Allow-Headers"]}, x-github-token`,
};

const requestSchema = z.object({
  endpoint: z.string().min(1).max(2048).regex(/^\/(?!\/)[^\\\s]*$/),
  method: z.enum(["GET"]).default("GET"),
});

serve(async (req) => {
  // Handle CORS preflight requests
  if (req.method === 'OPTIONS') {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const parsedRequest = requestSchema.safeParse(await req.json());
    if (!parsedRequest.success) {
      return new Response(
        JSON.stringify({ error: "Invalid request", details: parsedRequest.error.flatten() }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }
    const { endpoint, method } = parsedRequest.data;

    // Get user-provided token from header (if any)
    const userToken = req.headers.get("x-github-token")?.trim() || null;
    const serverToken = Deno.env.get("GITHUB_TOKEN")?.trim() || null;
    const githubUrl = new URL(endpoint, "https://api.github.com");
    if (githubUrl.origin !== "https://api.github.com") {
      return new Response(
        JSON.stringify({ error: "Only GitHub API endpoints are allowed" }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    const attempts: Array<{ token: string | null; source: string }> = [];
    if (userToken) attempts.push({ token: userToken, source: "user" });
    if (serverToken && serverToken !== userToken) attempts.push({ token: serverToken, source: "server" });
    attempts.push({ token: null, source: "unauthenticated" });

    let githubResponse: Response | null = null;
    for (const attempt of attempts) {
      const githubHeaders: Record<string, string> = {
        Accept: "application/vnd.github.v3+json",
        "User-Agent": "Lovable-CodebaseViewer",
      };
      if (attempt.token) githubHeaders.Authorization = `Bearer ${attempt.token}`;

      console.log(`Proxying GitHub request with ${attempt.source} access`);
      const response = await fetch(githubUrl, { method, headers: githubHeaders, redirect: "error" });
      if (response.status === 401 && attempt.token) {
        console.warn(`GitHub rejected the ${attempt.source} token (401); trying the next access option`);
        continue;
      }
      githubResponse = response;
      break;
    }

    if (!githubResponse) {
      throw new Error("GitHub request could not be completed");
    }

    // Get rate limit info for logging
    const rateLimit = githubResponse.headers.get("x-ratelimit-remaining");
    const rateLimitReset = githubResponse.headers.get("x-ratelimit-reset");
    console.log(`GitHub API rate limit remaining: ${rateLimit}, resets at: ${rateLimitReset}`);

    if (!githubResponse.ok) {
      const errorText = await githubResponse.text();
      console.error(`GitHub API error: ${githubResponse.status} - ${errorText}`);
      return new Response(
        JSON.stringify({
          error: `GitHub API error: ${githubResponse.status}`,
          details: errorText,
        }),
        { status: githubResponse.status, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    const data = await githubResponse.json();
    return new Response(
      JSON.stringify(data),
      {
        status: 200, 
        headers: {
          ...corsHeaders,
          "Content-Type": "application/json",
          "X-RateLimit-Remaining": rateLimit || "",
          "X-RateLimit-Reset": rateLimitReset || "",
        },
      }
    );
  } catch (error: unknown) {
    console.error("Proxy error:", error);
    const message = error instanceof Error ? error.message : 'Internal server error';
    return new Response(
      JSON.stringify({ error: message }),
      { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }
});
