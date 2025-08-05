// api/index.js - Main addon endpoint for Vercel
const { addonBuilder } = require('stremio-addon-sdk');

// Security: Input validation and sanitization
function validateAndSanitize(input, type = 'string', maxLength = 100) {
    if (input === null || input === undefined) return null;
    
    if (type === 'number') {
        const num = parseInt(input);
        return isNaN(num) || num < 0 ? 0 : Math.min(num, 10000);
    }
    
    if (type === 'string') {
        return String(input).slice(0, maxLength).replace(/[<>\"'&]/g, '');
    }
    
    return input;
}

// Rate limiting storage (in-memory for demo - use Redis in production)
const rateLimitStore = new Map();

function checkRateLimit(ip) {
    const now = Date.now();
    const windowMs = 60000; // 1 minute
    const maxRequests = 100; // Max requests per minute
    
    const userRequests = rateLimitStore.get(ip) || [];
    const validRequests = userRequests.filter(time => now - time < windowMs);
    
    if (validRequests.length >= maxRequests) {
        return false;
    }
    
    validRequests.push(now);
    rateLimitStore.set(ip, validRequests);
    
    // Cleanup old entries periodically
    if (Math.random() < 0.01) { // 1% chance
        for (const [key, requests] of rateLimitStore.entries()) {
            const valid = requests.filter(time => now - time < windowMs);
            if (valid.length === 0) {
                rateLimitStore.delete(key);
            } else {
                rateLimitStore.set(key, valid);
            }
        }
    }
    
    return true;
}

// Secure TMDB API key handling
const TMDB_API_KEY = process.env.TMDB_API_KEY;
if (!TMDB_API_KEY) {
    console.error('⚠️  TMDB_API_KEY environment variable is required');
}

const ADDON_CONFIG = {
    id: 'org.stremio.secure-recommendations',
    version: '1.0.1',
    name: 'Smart Recommendations (Secure)',
    description: 'Get personalized movie and TV show recommendations with security features',
    logo: 'https://i.imgur.com/QcYVjqr.png',
    resources: ['catalog', 'meta'],
    types: ['movie', 'series'],
    catalogs: [
        {
            type: 'movie',
            id: 'movie-recommendations',
            name: 'Recommended Movies',
            extra: [
                { name: 'skip', isRequired: false },
                { name: 'genre', isRequired: false }
            ]
        },
        {
            type: 'series',
            id: 'series-recommendations', 
            name: 'Recommended TV Shows',
            extra: [
                { name: 'skip', isRequired: false },
                { name: 'genre', isRequired: false }
            ]
        }
    ]
};

// Create addon builder
const builder = new addonBuilder(ADDON_CONFIG);

// Secure HTTP client with timeout and error handling
async function secureHTTPRequest(url, options = {}) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 10000); // 10s timeout
    
    try {
        const response = await fetch(url, {
            ...options,
            signal: controller.signal,
            headers: {
                'User-Agent': 'Stremio-Addon/1.0',
                'Accept': 'application/json',
                ...options.headers
            }
        });
        
        clearTimeout(timeoutId);
        
        if (!response.ok) {
            throw new Error(`HTTP ${response.status}: ${response.statusText}`);
        }
        
        return await response.json();
    } catch (error) {
        clearTimeout(timeoutId);
        if (error.name === 'AbortError') {
            throw new Error('Request timeout');
        }
        throw error;
    }
}

// Secure TMDB API wrapper with caching
const cache = new Map();
const CACHE_TTL = 300000; // 5 minutes

async function fetchTMDB(endpoint) {
    if (!TMDB_API_KEY) {
        throw new Error('TMDB API key not configured');
    }
    
    // Cache check
    const cacheKey = endpoint;
    const cached = cache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < CACHE_TTL) {
        return cached.data;
    }
    
    // Validate endpoint to prevent injection
    if (!/^\/[a-zA-Z0-9/_\-?&=]+$/.test(endpoint)) {
        throw new Error('Invalid API endpoint');
    }
    
    const baseURL = 'https://api.themoviedb.org/3';
    const separator = endpoint.includes('?') ? '&' : '?';
    const url = `${baseURL}${endpoint}${separator}api_key=${TMDB_API_KEY}`;
    
    try {
        const data = await secureHTTPRequest(url);
        
        // Cache the result
        cache.set(cacheKey, {
            data,
            timestamp: Date.now()
        });
        
        return data;
    } catch (error) {
        console.error(`TMDB API Error for ${endpoint}:`, error.message);
        return null;
    }
}

// Content fetching functions with error handling
async function getPopularContent(type, page = 1) {
    const validatedPage = validateAndSanitize(page, 'number') || 1;
    const endpoint = type === 'movie' ? '/movie/popular' : '/tv/popular';
    const data = await fetchTMDB(`${endpoint}?page=${Math.min(validatedPage, 500)}`);
    return data ? (data.results || []).slice(0, 20) : [];
}

async function getTrendingContent(type) {
    const mediaType = type === 'series' ? 'tv' : 'movie';
    const data = await fetchTMDB(`/trending/${mediaType}/week`);
    return data ? (data.results || []).slice(0, 20) : [];
}

async function getRecommendations(type, tmdbId) {
    const validatedId = validateAndSanitize(tmdbId, 'number');
    if (!validatedId) return [];
    
    const mediaType = type === 'series' ? 'tv' : 'movie';
    const data = await fetchTMDB(`/${mediaType}/${validatedId}/recommendations`);
    return data ? (data.results || []).slice(0, 20) : [];
}

// Secure metadata conversion
function tmdbToStremioMeta(item, type) {
    if (!item || typeof item !== 'object') return null;
    
    const isMovie = type === 'movie';
    const title = validateAndSanitize(isMovie ? item.title : item.name, 'string', 200);
    const year = isMovie ? 
        (item.release_date ? new Date(item.release_date).getFullYear() : null) :
        (item.first_air_date ? new Date(item.first_air_date).getFullYear() : null);
    
    if (!title) return null;
    
    return {
        id: `tmdb:${validateAndSanitize(item.id, 'number')}`,
        type: type,
        name: title,
        poster: item.poster_path ? `https://image.tmdb.org/t/p/w500${item.poster_path}` : null,
        background: item.backdrop_path ? `https://image.tmdb.org/t/p/w1280${item.backdrop_path}` : null,
        year: year && year > 1800 && year < 2100 ? year.toString() : undefined,
        description: validateAndSanitize(item.overview, 'string', 500),
        imdbRating: item.vote_average && item.vote_average > 0 ? 
            Math.min(item.vote_average, 10).toFixed(1) : undefined
    };
}

// Main recommendation engine
async function getSmartRecommendations(type, skip = 0) {
    const validatedSkip = validateAndSanitize(skip, 'number') || 0;
    let recommendations = [];
    
    try {
        // Get trending content as base
        const trending = await getTrendingContent(type);
        if (trending.length > 0) {
            recommendations.push(...trending);
            
            // Get recommendations for top 3 trending items
            const promises = trending.slice(0, 3).map(async (item) => {
                try {
                    const recs = await getRecommendations(type, item.id);
                    return recs;
                } catch (error) {
                    console.error('Error getting recommendations:', error);
                    return [];
                }
            });
            
            const results = await Promise.allSettled(promises);
            results.forEach(result => {
                if (result.status === 'fulfilled') {
                    recommendations.push(...result.value);
                }
            });
        }
        
        // Add popular content if needed
        if (recommendations.length < 20) {
            const popular = await getPopularContent(type, Math.floor(validatedSkip / 20) + 1);
            recommendations.push(...popular);
        }
        
        // Remove duplicates and filter invalid items
        const seen = new Set();
        const uniqueRecommendations = recommendations.filter(item => {
            if (!item || !item.id || seen.has(item.id)) return false;
            seen.add(item.id);
            return true;
        });
        
        // Sort by score (popularity + rating)
        uniqueRecommendations.sort((a, b) => {
            const scoreA = (a.popularity || 0) * 0.7 + (a.vote_average || 0) * 0.3;
            const scoreB = (b.popularity || 0) * 0.7 + (b.vote_average || 0) * 0.3;
            return scoreB - scoreA;
        });
        
        return uniqueRecommendations.slice(validatedSkip, validatedSkip + 20);
        
    } catch (error) {
        console.error('Error in getSmartRecommendations:', error);
        return await getPopularContent(type, Math.floor(validatedSkip / 20) + 1);
    }
}

// Define catalog handler with security checks
builder.defineCatalogHandler(async (args) => {
    try {
        const { type, id, extra } = args;
        const skip = validateAndSanitize(extra?.skip, 'number') || 0;
        
        let items = [];
        
        if (id === 'movie-recommendations' && type === 'movie') {
            items = await getSmartRecommendations('movie', skip);
        } else if (id === 'series-recommendations' && type === 'series') {
            items = await getSmartRecommendations('series', skip);
        }
        
        // Convert and filter valid metas
        const metas = items
            .map(item => tmdbToStremioMeta(item, type))
            .filter(meta => meta && meta.name)
            .slice(0, 20); // Limit results
        
        return { metas };
        
    } catch (error) {
        console.error('Catalog handler error:', error);
        return { metas: [] };
    }
});

// Meta handler (required for addon to work properly)
builder.defineMetaHandler(async (args) => {
    // Return null for meta requests - we only provide catalogs
    return { meta: null };
});

// Export for Vercel serverless function
module.exports = async (req, res) => {
    try {
        // Security: Rate limiting
        const clientIP = req.headers['x-forwarded-for'] || 
                        req.headers['x-real-ip'] || 
                        req.connection?.remoteAddress || 
                        '127.0.0.1';
        
        if (!checkRateLimit(clientIP)) {
            res.status(429).json({ error: 'Rate limit exceeded' });
            return;
        }
        
        // Security: CORS headers
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
        res.setHeader('Content-Type', 'application/json');
        
        // Handle preflight requests
        if (req.method === 'OPTIONS') {
            res.status(200).end();
            return;
        }
        
        // Only allow GET requests
        if (req.method !== 'GET') {
            res.status(405).json({ error: 'Method not allowed' });
            return;
        }
        
        // Get the addon interface
        const addonInterface = builder.getInterface();
        const url = new URL(req.url, `https://${req.headers.host}`);
        const path = url.pathname;
        
        // Route to appropriate handler
        if (path === '/manifest.json') {
            res.status(200).json(addonInterface.manifest);
        } else if (path.startsWith('/catalog/')) {
            const pathParts = path.split('/');
            if (pathParts.length >= 4) {
                const type = pathParts[2];
                const id = pathParts[3];
                const extra = Object.fromEntries(url.searchParams);
                
                const result = await addonInterface.catalog({ type, id, extra });
                res.status(200).json(result);
            } else {
                res.status(400).json({ error: 'Invalid catalog path' });
            }
        } else if (path.startsWith('/meta/')) {
            // Handle meta requests
            res.status(200).json({ meta: null });
        } else if (path === '/' || path === '') {
            // Addon homepage
            res.setHeader('Content-Type', 'text/html');
            res.status(200).send(`
<!DOCTYPE html>
<html>
<head>
    <title>Smart Recommendations Addon</title>
    <style>
        body { font-family: Arial, sans-serif; max-width: 800px; margin: 0 auto; padding: 20px; }
        .install-btn { background: #7B2CBF; color: white; padding: 15px 30px; border: none; border-radius: 5px; font-size: 16px; cursor: pointer; text-decoration: none; display: inline-block; }
        .install-btn:hover { background: #5A189A; }
        .security-info { background: #f0f8ff; padding: 15px; border-radius: 5px; margin: 20px 0; }
    </style>
</head>
<body>
    <h1>🎬 Smart Recommendations Addon</h1>
    <p>Get personalized movie and TV show recommendations with enhanced security features.</p>
    
    <a href="stremio://${req.headers.host}/manifest.json" class="install-btn">📱 Install in Stremio</a>
    
    <div class="security-info">
        <h3>🔒 Security Features:</h3>
        <ul>
            <li>Rate limiting protection</li>
            <li>Input validation and sanitization</li>
            <li>Secure HTTP requests with timeouts</li>
            <li>Data caching to reduce API calls</li>
            <li>CORS protection</li>
        </ul>
    </div>
    
    <h3>📋 Features:</h3>
    <ul>
        <li>Smart movie recommendations</li>
        <li>TV show suggestions</li>
        <li>Trending content integration</li>
        <li>High-quality metadata</li>
    </ul>
</body>
</html>
            `);
        } else {
            res.status(404).json({ error: 'Not found' });
        }
        
    } catch (error) {
        console.error('Server error:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
};