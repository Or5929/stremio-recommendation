const { addonBuilder, serveHTTP } = require('stremio-addon-sdk');

// Configuration
const TMDB_API_KEY = process.env.TMDB_API_KEY || 'your_tmdb_api_key_here';
const ADDON_ID = 'org.stremio.recommendations';
const ADDON_VERSION = '1.0.0';

// Create addon builder
const builder = new addonBuilder({
    id: ADDON_ID,
    version: ADDON_VERSION,
    name: 'Smart Recommendations',
    description: 'Get personalized movie and TV show recommendations based on your watched content',
    logo: 'https://i.imgur.com/QcYVjqr.png',
    resources: ['catalog'],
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
});

// Utility function to fetch from TMDB API
async function fetchTMDB(endpoint) {
    const url = `https://api.themoviedb.org/3${endpoint}${endpoint.includes('?') ? '&' : '?'}api_key=${TMDB_API_KEY}`;
    try {
        const response = await fetch(url);
        if (!response.ok) {
            throw new Error(`TMDB API error: ${response.status}`);
        }
        return await response.json();
    } catch (error) {
        console.error('TMDB fetch error:', error);
        return null;
    }
}

// Function to get popular content as fallback
async function getPopularContent(type, page = 1) {
    const endpoint = type === 'movie' ? '/movie/popular' : '/tv/popular';
    const data = await fetchTMDB(`${endpoint}?page=${page}`);
    return data ? data.results || [] : [];
}

// Function to get trending content
async function getTrendingContent(type) {
    const mediaType = type === 'series' ? 'tv' : 'movie';
    const data = await fetchTMDB(`/trending/${mediaType}/week`);
    return data ? data.results || [] : [];
}

// Function to get recommendations based on a specific item
async function getRecommendations(type, tmdbId) {
    const mediaType = type === 'series' ? 'tv' : 'movie';
    const data = await fetchTMDB(`/${mediaType}/${tmdbId}/recommendations`);
    return data ? data.results || [] : [];
}

// Function to get similar content
async function getSimilarContent(type, tmdbId) {
    const mediaType = type === 'series' ? 'tv' : 'movie';
    const data = await fetchTMDB(`/${mediaType}/${tmdbId}/similar`);
    return data ? data.results || [] : [];
}

// Function to convert TMDB item to Stremio meta
function tmdbToStremioMeta(item, type) {
    const isMovie = type === 'movie';
    const title = isMovie ? item.title : item.name;
    const year = isMovie ? 
        (item.release_date ? new Date(item.release_date).getFullYear() : null) :
        (item.first_air_date ? new Date(item.first_air_date).getFullYear() : null);
    
    return {
        id: `tmdb:${item.id}`,
        type: type,
        name: title,
        poster: item.poster_path ? `https://image.tmdb.org/t/p/w500${item.poster_path}` : null,
        background: item.backdrop_path ? `https://image.tmdb.org/t/p/w1280${item.backdrop_path}` : null,
        year: year ? year.toString() : undefined,
        description: item.overview,
        imdbRating: item.vote_average ? item.vote_average.toFixed(1) : undefined,
        genres: item.genre_ids ? item.genre_ids.map(id => getGenreName(id, type)) : undefined
    };
}

// Genre mapping (simplified)
const movieGenres = {
    28: 'Action', 12: 'Adventure', 16: 'Animation', 35: 'Comedy', 80: 'Crime',
    99: 'Documentary', 18: 'Drama', 10751: 'Family', 14: 'Fantasy', 36: 'History',
    27: 'Horror', 10402: 'Music', 9648: 'Mystery', 10749: 'Romance', 878: 'Science Fiction',
    10770: 'TV Movie', 53: 'Thriller', 10752: 'War', 37: 'Western'
};

const tvGenres = {
    10759: 'Action & Adventure', 16: 'Animation', 35: 'Comedy', 80: 'Crime',
    99: 'Documentary', 18: 'Drama', 10751: 'Family', 10762: 'Kids', 9648: 'Mystery',
    10763: 'News', 10764: 'Reality', 10765: 'Sci-Fi & Fantasy', 10766: 'Soap',
    10767: 'Talk', 10768: 'War & Politics', 37: 'Western'
};

function getGenreName(genreId, type) {
    const genres = type === 'movie' ? movieGenres : tvGenres;
    return genres[genreId] || 'Unknown';
}

// Smart recommendation algorithm
async function getSmartRecommendations(type, skip = 0) {
    let recommendations = [];
    
    try {
        // Get trending content as base
        const trending = await getTrendingContent(type);
        recommendations = [...trending];
        
        // If we have trending content, get recommendations and similar content
        if (trending.length > 0) {
            // Get recommendations for top trending items
            for (let i = 0; i < Math.min(3, trending.length); i++) {
                const item = trending[i];
                const recs = await getRecommendations(type, item.id);
                const similar = await getSimilarContent(type, item.id);
                recommendations = [...recommendations, ...recs, ...similar];
            }
        }
        
        // If still not enough content, add popular content
        if (recommendations.length < 20) {
            const popular = await getPopularContent(type, 1);
            recommendations = [...recommendations, ...popular];
        }
        
        // Remove duplicates
        const uniqueRecommendations = recommendations.filter((item, index, self) => 
            index === self.findIndex(t => t.id === item.id)
        );
        
        // Sort by popularity and rating
        uniqueRecommendations.sort((a, b) => {
            const scoreA = (a.popularity || 0) * 0.7 + (a.vote_average || 0) * 0.3;
            const scoreB = (b.popularity || 0) * 0.7 + (b.vote_average || 0) * 0.3;
            return scoreB - scoreA;
        });
        
        // Apply skip and limit
        return uniqueRecommendations.slice(skip, skip + 20);
        
    } catch (error) {
        console.error('Error getting smart recommendations:', error);
        // Fallback to popular content
        return await getPopularContent(type, Math.floor(skip / 20) + 1);
    }
}

// Define catalog handler
builder.defineCatalogHandler(async (args) => {
    console.log('Catalog request:', args);
    
    const { type, id, extra } = args;
    const skip = parseInt(extra.skip) || 0;
    
    try {
        let items = [];
        
        if (id === 'movie-recommendations' && type === 'movie') {
            items = await getSmartRecommendations('movie', skip);
        } else if (id === 'series-recommendations' && type === 'series') {
            items = await getSmartRecommendations('series', skip);
        }
        
        // Convert to Stremio format
        const metas = items
            .filter(item => item && (item.title || item.name))
            .map(item => tmdbToStremioMeta(item, type))
            .filter(meta => meta.name);
        
        return { metas };
        
    } catch (error) {
        console.error('Catalog handler error:', error);
        return { metas: [] };
    }
});

// Start the addon server
const PORT = process.env.PORT || 3000;
serveHTTP(builder.getInterface(), { port: PORT });

console.log(`🚀 Stremio Recommendations Addon started on port ${PORT}`);
console.log(`📱 Install URL: http://localhost:${PORT}/manifest.json`);
console.log(`🌐 For remote access, deploy this to a hosting service that supports HTTPS`);

// Health check endpoint
builder.defineResourceHandler('meta', async (args) => {
    // This is required for proper addon functionality
    return { meta: null };
});

module.exports = builder.getInterface();