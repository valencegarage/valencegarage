// Tells the Valence app which country a visitor is in, as two letters. Stores nothing.
const OK = ['https://valencegarage.github.io', 'http://localhost:8317'];
export default {
  fetch(request) {
    const origin = request.headers.get('Origin') || '';
    if (!OK.includes(origin)) return new Response('origin not allowed', { status: 403 });
    return new Response(request.cf?.country || '', {
      headers: { 'Access-Control-Allow-Origin': origin, 'Vary': 'Origin', 'Cache-Control': 'no-store', 'Content-Type': 'text/plain' },
    });
  },
};
