import type { Express, Request, Response } from 'express';

type GooglePrediction = {
  description: string;
  place_id: string;
  structured_formatting?: {
    main_text?: string;
    secondary_text?: string;
  };
  types?: string[];
};

function mapsKey(): string | null {
  const key =
    process.env.GOOGLE_MAPS_API_KEY?.trim() ||
    process.env.GOOGLE_PLACES_API_KEY?.trim() ||
    process.env.VITE_GOOGLE_MAPS_API_KEY?.trim() ||
    '';
  return key || null;
}

export function registerPlacesRoutes(app: Express) {
  app.get('/api/places/status', (_req: Request, res: Response) => {
    res.json({ google: Boolean(mapsKey()) });
  });

  app.get('/api/places/autocomplete', async (req: Request, res: Response) => {
    const key = mapsKey();
    if (!key) {
      return res.status(503).json({
        error: 'Google Maps API key is not configured. Set GOOGLE_MAPS_API_KEY in .env',
        google: false,
      });
    }

    const input = String(req.query.q || req.query.input || '').trim();
    if (input.length < 2) {
      return res.json({ predictions: [], google: true });
    }

    try {
      const params = new URLSearchParams({
        input,
        key,
        language: String(req.query.language || 'en'),
      });
      const sessionToken = String(req.query.sessiontoken || '').trim();
      if (sessionToken) params.set('sessiontoken', sessionToken);

      const url = `https://maps.googleapis.com/maps/api/place/autocomplete/json?${params}`;
      const upstream = await fetch(url);
      const data = (await upstream.json()) as {
        status: string;
        error_message?: string;
        predictions?: GooglePrediction[];
      };

      if (data.status !== 'OK' && data.status !== 'ZERO_RESULTS') {
        return res.status(502).json({
          error: data.error_message || `Google Places error: ${data.status}`,
          status: data.status,
          google: true,
        });
      }

      const predictions = (data.predictions || []).map((p) => ({
        placeId: p.place_id,
        description: p.description,
        mainText: p.structured_formatting?.main_text || p.description.split(',')[0],
        secondaryText: p.structured_formatting?.secondary_text || '',
        types: p.types || [],
      }));

      return res.json({ predictions, google: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Places autocomplete failed';
      return res.status(500).json({ error: message, google: true });
    }
  });

  app.get('/api/places/details', async (req: Request, res: Response) => {
    const key = mapsKey();
    if (!key) {
      return res.status(503).json({
        error: 'Google Maps API key is not configured. Set GOOGLE_MAPS_API_KEY in .env',
        google: false,
      });
    }

    const placeId = String(req.query.placeId || req.query.place_id || '').trim();
    if (!placeId) {
      return res.status(400).json({ error: 'placeId is required' });
    }

    try {
      const params = new URLSearchParams({
        place_id: placeId,
        key,
        fields: 'place_id,name,formatted_address,geometry',
        language: String(req.query.language || 'en'),
      });
      const sessionToken = String(req.query.sessiontoken || '').trim();
      if (sessionToken) params.set('sessiontoken', sessionToken);

      const url = `https://maps.googleapis.com/maps/api/place/details/json?${params}`;
      const upstream = await fetch(url);
      const data = (await upstream.json()) as {
        status: string;
        error_message?: string;
        result?: {
          place_id?: string;
          name?: string;
          formatted_address?: string;
          geometry?: { location?: { lat: number; lng: number } };
        };
      };

      if (data.status !== 'OK' || !data.result?.geometry?.location) {
        return res.status(502).json({
          error: data.error_message || `Google Places details error: ${data.status}`,
          status: data.status,
        });
      }

      const r = data.result;
      return res.json({
        placeId: r.place_id || placeId,
        name: r.name || '',
        label: r.formatted_address || r.name || '',
        lat: r.geometry!.location!.lat,
        lng: r.geometry!.location!.lng,
        google: true,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Places details failed';
      return res.status(500).json({ error: message });
    }
  });
}
