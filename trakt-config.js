/* Trakt — read-only access to the owner's PUBLIC watch history (Stremio
 * logs each episode there). Both values are public by design, like the
 * Supabase anon key and the TMDb key: the client id identifies this site's
 * Trakt app, and a public profile's history needs nothing else.
 *
 * Fill in after (1) making the Trakt profile public and (2) registering a
 * Trakt API app (app.trakt.tv/settings/apps/api/new, or "My Apps" on
 * developer.trakt.tv; needs a verified GitHub account) with JavaScript (CORS)
 * origins https://kejjeh.github.io and http://localhost:8770, then copying its
 * Client ID. No client secret is needed: this site never signs in to Trakt.
 * See docs/TONIGHT.md. Empty values: the Tonight page works on
 * "Mark watched" taps alone. */
window.TRAKT_CLIENT_ID = "TPbW0YLlpWHpco6NbOhfjRmwBcYe7quha5-BFmVPWnA";
window.TRAKT_USER = "kejjeh";
