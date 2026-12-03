import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { recordVisualUsage } from './database.js';

const execFileAsync = promisify(execFile);
const ARCHIVAL_CACHE_DIR = path.join(process.cwd(), 'data', 'media', 'archival-cache');

export interface ArchivalAssetResult {
  source: 'wikimedia-commons' | 'historical-archive' | null;
  filePath: string | null;
  title?: string;
  mimeType?: string;
  url?: string;
}

export interface ArchivalFetchOptions {
  fallbackTerms?: string[];
  fallbackQueries?: string[];
  usedUrls?: Set<string>;
  usedTitles?: Set<string>;
  index?: number;
  reelId?: string;
}

function hashKey(str: string): string {
  return crypto.createHash('md5').update(str).digest('hex').slice(0, 16);
}

const BAD_ARCHIVAL_TITLE_PATTERN = /flag|icon|symbol|logo|insignia|emblem|coat_of_arms|collage|diptych|triptych|montage|multi[-_]?panel|souvenir|postcard[-_]?rack|gift[-_]?shop|qr[-_]?code|barcode|locator[-_]?map|blank[-_]?map|wikimedia|commons[-_]?logo|oojs|ambox|edit-clear|question_book|padlock|stub|wiki|\.gif$/i;

/**
 * Queries English Wikipedia's curated article media-list for authentic historical photographs
 * directly embedded on the topic's encyclopedia entry (far cleaner than raw keyword search).
 */
async function fetchWikipediaArticleImages(
  searchTerms: string[],
  options: ArchivalFetchOptions
): Promise<Array<{ title: string; url: string; width: number; height: number; mime: string }>> {
  const headers = {
    'User-Agent': 'TheUntoldArchive/1.0 (contact@theuntoldarch.com; documentary education project)'
  };

  // Expand candidate search terms with rarest distinctive nouns (e.g. "Lascaux" from "Sealed Gallery of Lascaux")
  const expandedTerms: string[] = [];
  for (const rawTerm of searchTerms.slice(0, 3)) {
    const clean = rawTerm
      .replace(/^(the|a|an)\s+/i, '')
      .replace(/[:\-\—\(].*$/, '')
      .trim();
    if (clean.length >= 4) expandedTerms.push(clean);
    const rareWords = clean
      .replace(/[^a-zA-Z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter(w => w.length >= 5 && !/^(gallery|sealed|hidden|secret|mystery|ancient|discovery|story|chronicle|event|incident|floors|buried|infinite|forbidden)$/i.test(w));
    if (rareWords.length > 0) {
      expandedTerms.push(rareWords[rareWords.length - 1]);
    }
  }

  for (const cleanTerm of Array.from(new Set(expandedTerms)).slice(0, 4)) {
    if (cleanTerm.length < 4) continue;

    try {
      const searchUrl = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(cleanTerm)}&srlimit=3&format=json`;
      const sResp = await fetch(searchUrl, { headers, signal: AbortSignal.timeout(7000) });
      if (!sResp.ok) continue;
      const sData: any = await sResp.json();
      const hits: any[] = sData?.query?.search || [];

      const termTokens = cleanTerm
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter(w => w.length >= 5 && !/^(gallery|sealed|hidden|secret|mystery|ancient|discovery|story|chronicle|event|incident|floors|buried|infinite|forbidden)$/i.test(w));

      // Sort Wikipedia hits so articles whose title contains our distinctive entity come FIRST
      hits.sort((a, b) => {
        const aTitle = String(a?.title || '').toLowerCase();
        const bTitle = String(b?.title || '').toLowerCase();
        const aMatch = termTokens.filter(tk => aTitle.includes(tk)).length;
        const bMatch = termTokens.filter(tk => bTitle.includes(tk)).length;
        return bMatch - aMatch;
      });

      for (const hit of hits) {
        const pageTitle = String(hit?.title || '').trim();
        if (!pageTitle) continue;
        // Skip overly broad single-word encyclopedia topics unless the query itself matches the title
        const lowerPageTitle = pageTitle.toLowerCase();
        if (pageTitle.split(/\s+/).length === 1 &&
            /^(art|history|science|cave|city|ocean|earth|war|time|water|gold|music|painting)$/i.test(pageTitle) &&
            !termTokens.includes(lowerPageTitle)) {
          continue;
        }
        // If our query has distinctive entities (e.g. "lascaux") and this encyclopedia page doesn't match any of them in its title, skip broad pages
        if (termTokens.length > 0 && !termTokens.some(tk => lowerPageTitle.includes(tk)) && hits.some(h => termTokens.some(tk => String(h?.title || '').toLowerCase().includes(tk)))) {
          continue;
        }

        const mediaUrl = `https://en.wikipedia.org/api/rest_v1/page/media-list/${encodeURIComponent(pageTitle.replace(/ /g, '_'))}`;
        const mResp = await fetch(mediaUrl, { headers, signal: AbortSignal.timeout(8000) });
        if (!mResp.ok) continue;
        const mData: any = await mResp.json();
        const items: any[] = Array.isArray(mData?.items) ? mData.items : [];

        const candidates: Array<{ title: string; url: string; width: number; height: number; mime: string; relevance: number }> = [];
        for (const item of items) {
          if (item?.type !== 'image') continue;
          const title = String(item?.title || '');
          if (!title || BAD_ARCHIVAL_TITLE_PATTERN.test(title)) continue;
          if (/\.(svg|gif|tif|tiff)$/i.test(title)) continue;
          if (options.usedTitles?.has(title)) continue;

          // Pick highest-resolution srcset entry available (prefer >= 800px)
          const srcset: any[] = Array.isArray(item?.srcset) ? item.srcset : [];
          const bestSrc = srcset[srcset.length - 1]?.src || srcset[0]?.src || '';
          if (!bestSrc) continue;
          const fullUrl = bestSrc.startsWith('//') ? `https:${bestSrc}` : bestSrc;
          if (/\.gif(\?|$)/i.test(fullUrl)) continue;
          if (options.usedUrls?.has(fullUrl)) continue;

          const width = Number(item?.original?.width || srcset[srcset.length - 1]?.width || 1000);
          const height = Number(item?.original?.height || srcset[srcset.length - 1]?.height || 800);
          if (width > 0 && height > 0) {
            const ratio = width / height;
            if (ratio < 0.42 || ratio > 2.4) continue;
          }

          const lowerItemTitle = title.toLowerCase();
          let relevance = 0;
          for (const tk of termTokens) {
            if (lowerItemTitle.includes(tk)) relevance += 10;
            if (lowerPageTitle.includes(tk)) relevance += 4;
          }

          candidates.push({
            title,
            url: fullUrl,
            width,
            height,
            mime: 'image/jpeg',
            relevance
          });
        }

        if (candidates.length > 0) {
          candidates.sort((a, b) => b.relevance - a.relevance);
          console.info(`[Archival Engine] 📖 Found ${candidates.length} curated Wikipedia photos from "${pageTitle}" for "${cleanTerm}".`);
          return candidates;
        }
      }
    } catch {
      // Fall through cleanly to Wikimedia Commons search
    }
  }
  return [];
}

/**
 * Searches Wikimedia Commons for authentic, public-domain historical photographs,
 * vintage newspaper clippings, declassified documents, and satellite images.
 * Supports distinct multi-image fetching via usedUrls / usedTitles tracking.
 */
export async function fetchWikimediaArchivalImage(
  query: string,
  fallbackTermsOrOptions?: string[] | ArchivalFetchOptions
): Promise<ArchivalAssetResult> {
  if (!query || query.trim().length < 3) {
    return { source: null, filePath: null };
  }

  const options: ArchivalFetchOptions = Array.isArray(fallbackTermsOrOptions)
    ? { fallbackTerms: fallbackTermsOrOptions }
    : (fallbackTermsOrOptions || {});

  await fs.mkdir(ARCHIVAL_CACHE_DIR, { recursive: true });

  // Build candidate queries in priority order
  const candidates: string[] = [];

  // Helper to clean spoken narrative filler from search queries
  const cleanSpokenFiller = (str: string) => {
    return str
      .replace(/^(during the|in the|in \d{4}|during \d{4}|at the|on the|when the|according to|after the|before the|around \d{4}|by \d{4})\s+/i, '')
      .replace(/^(a farmer digging|a simple drainage ditch in|without tripping any alarms|priceless volumes vanished|to those who exploit|zero written records|migrate or was|share your theory|did they|below\.?)/i, '')
      .replace(/[^\w\s-]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  };

  const fallbacks = options.fallbackTerms || options.fallbackQueries;

  // Prioritize primary subject / entity from fallbacks or query
  if (Array.isArray(fallbacks)) {
    for (const term of fallbacks) {
      const cleanTerm = cleanSpokenFiller(term);
      if (cleanTerm && cleanTerm.length >= 3) {
        candidates.push(cleanTerm);
      }
    }
  }

  const cleanInitial = cleanSpokenFiller(query);
  if (cleanInitial) candidates.push(cleanInitial);

  // If query had subtitles or colons, extract the primary subject
  const coreSubject = cleanSpokenFiller(query.split(/[:\-\—\(]/)[0]);
  if (coreSubject && coreSubject.length >= 4 && coreSubject !== cleanInitial) {
    candidates.push(coreSubject);
  }

  const uniqueCandidates = Array.from(new Set(candidates));

  // TIER 1A: Curated Wikipedia Article Media-List (exact photographs of the actual event/place/artifact)
  const wikiArticleImgs = await fetchWikipediaArticleImages(uniqueCandidates, options);
  for (const chosen of wikiArticleImgs.slice(0, 4)) {
    try {
      const cacheKey = hashKey(chosen.url);
      const cachePattern = path.join(ARCHIVAL_CACHE_DIR, `wiki-${cacheKey}.jpg`);
      if (fsSync.existsSync(cachePattern) && (await fs.stat(cachePattern)).size > 20000) {
        if (options.usedUrls) options.usedUrls.add(chosen.url);
        if (options.usedTitles) options.usedTitles.add(chosen.title);
        recordVisualUsage({
          assetType: 'archival_image',
          source: 'wikimedia',
          sourceUrl: chosen.url,
          identifier: chosen.title,
          query: uniqueCandidates[0] || query,
          reelId: options.reelId
        });
        return {
          source: 'wikimedia-commons',
          filePath: cachePattern,
          title: chosen.title,
          mimeType: chosen.mime,
          url: chosen.url
        };
      }

      const imgResp = await fetch(chosen.url, {
        headers: { 'User-Agent': 'TheUntoldArchive/1.0 (contact@theuntoldarch.com)' },
        signal: AbortSignal.timeout(15000)
      });
      if (!imgResp.ok) continue;
      const arrayBuf = await imgResp.arrayBuffer();
      if (arrayBuf.byteLength < 20000) continue;

      await fs.writeFile(cachePattern, Buffer.from(arrayBuf));
      if (options.usedUrls) options.usedUrls.add(chosen.url);
      if (options.usedTitles) options.usedTitles.add(chosen.title);
      recordVisualUsage({
        assetType: 'archival_image',
        source: 'wikimedia',
        sourceUrl: chosen.url,
        identifier: chosen.title,
        query: uniqueCandidates[0] || query,
        reelId: options.reelId
      });
      console.info(`[Archival Engine] ✅ Locked curated Wikipedia photo "${chosen.title}" (${arrayBuf.byteLength} bytes).`);
      return {
        source: 'wikimedia-commons',
        filePath: cachePattern,
        title: chosen.title,
        mimeType: chosen.mime,
        url: chosen.url
      };
    } catch {
      // Try next Wikipedia photo
    }
  }

  for (const targetQuery of uniqueCandidates.slice(0, 5)) {
    try {
      // Add filetype:bitmap to prioritize photographs, drawings, and documents over SVGs or audio
      const searchUrl = `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(targetQuery + ' filetype:bitmap')}&gsrnamespace=6&gsrlimit=12&prop=imageinfo&iiprop=url|size|mime&format=json`;

      console.info(`[Archival Engine] 🏛️ Searching Wikimedia Commons for historical records: "${targetQuery}"...`);

      const resp = await fetch(searchUrl, {
        headers: {
          'User-Agent': 'TheUntoldArchive/1.0 (contact@theuntoldarch.com; documentary education project)'
        },
        signal: AbortSignal.timeout(10000)
      });

      if (!resp.ok) {
        console.warn(`[Archival Engine] Wikimedia API returned status ${resp.status} for "${targetQuery}"`);
        continue;
      }

      const data: any = await resp.json();
      const pages = Object.values(data?.query?.pages || {}) as any[];

      if (!pages.length) continue;

      // Filter for valid images (jpeg, png, webp), prefer high-res photos
      const validImages = pages
        .map(p => {
          const info = p?.imageinfo?.[0];
          return {
            title: String(p?.title || ''),
            url: String(info?.url || ''),
            width: Number(info?.width || 0),
            height: Number(info?.height || 0),
            size: Number(info?.size || 0),
            mime: String(info?.mime || '')
          };
        })
        .filter(img => {
          if (!img.url) return false;
          if (!img.mime.startsWith('image/')) return false;
          // Skip tiny icons, flags, logos, collages, postcards, ads, or irrelevant diagrams
          if (img.width < 400 && img.height < 400) return false;
          if (img.width > 0 && img.height > 0) {
            const ratio = img.width / img.height;
            if (ratio < 0.45 || ratio > 2.35) return false;
          }
          if (/flag|icon|symbol|logo|insignia|emblem|coat_of_arms|collage|diptych|triptych|montage|multi[-_]?panel|souvenir|postcard[-_]?rack|gift[-_]?shop|qr[-_]?code|barcode|locator[-_]?map|blank[-_]?map|wikimedia|commons[-_]?logo/i.test(img.title)) {
            return false;
          }
          // Reject scientific bulletin scans, malacology/zoology/botany surveys, specimen charts unless explicitly queried
          if (/bulletin|proceedings|malacolog|mollusc|snail|gastropod|herbarium|taxonom|specimen|botan|entomolog|beetle|fossil_record|census|tax_record|telephone_directory|genealog/i.test(img.title) &&
              !/mollusc|snail|biology|fossil|specimen|botany|malacolog/i.test(targetQuery)) {
            return false;
          }
          if (/voltohm|r[oö]ntgen|x[-_]?ray|reklame|advertisement/i.test(img.title) && !/x[-_]?ray|roentgen|radiograph/i.test(targetQuery)) {
            return false;
          }
          // Avoid duplicate images in the same reel
          if (options.usedUrls && options.usedUrls.has(img.url)) return false;
          if (options.usedTitles && options.usedTitles.has(img.title)) return false;
          return true;
        });

      if (!validImages.length) continue;

      // Extract search keywords from targetQuery, filtering out generic search terms
      const queryWords = targetQuery
        .toLowerCase()
        .replace(/[^a-z0-9]/g, ' ')
        .split(/\s+/)
        .filter(w => w.length >= 3 && !/^(file|photo|image|bitmap|the|and|for|from|with|documented|archival|anomaly|declassified|index)$/i.test(w));

      const genericVisualModifiers = new Set([
        'photo', 'photograph', 'image', 'bitmap', 'document', 'diagram', 'map', 'chart',
        'archive', 'file', 'picture', 'illustration', 'drawing', 'sketch', 'plate',
        'stone', 'door', 'tunnel', 'cave', 'wall', 'room', 'hall', 'chamber', 'building',
        'water', 'ice', 'ocean', 'forest', 'mountain', 'valley', 'dark', 'vintage',
        'historic', 'historical', 'ancient', 'secret', 'mystery', 'underground',
        'subterranean', 'inside', 'exterior', 'interior', 'view', 'city', 'site',
        'under', 'over', 'into', 'about', 'near', 'farmer', 'digging', 'ditch', 'simple',
        'during', 'great', 'rare', 'book', 'books', 'room', 'rooms', 'stolen', 'heist',
        'first', 'second', 'third', 'without', 'behind', 'hidden', 'these', 'those'
      ]);

      // CRITICAL: Standalone years (e.g. 1987, 1933, 1945) or numbers must NEVER be treated as a subject match!
      // This prevents "The Great Rare Book Robbery 1987" from matching 1987 snail bulletins!
      const subjectWords = queryWords.filter(w =>
        !genericVisualModifiers.has(w) &&
        w.length >= 4 &&
        !/^\d{1,4}$/.test(w)
      );

      // Filter and score images by title relevance to target query
      const scoredImages = validImages
        .map(img => {
          const normalizedTitle = img.title.toLowerCase().replace(/[^a-z0-9]+/g, ' ');
          const lowerTitle = img.title.toLowerCase();

          // If specific subject nouns exist in the query (e.g. "derinkuyu", "catacombs", "vostok"),
          // require at least one core subject word to appear in the Wikimedia filename.
          // This blocks generic word traps like "stone door" -> Jerusalem souvenir postcard rack.
          if (subjectWords.length > 0) {
            const hasSubjectMatch = subjectWords.some(sw => normalizedTitle.includes(sw));
            if (!hasSubjectMatch) {
              return { img, matchScore: -20 };
            }
          }

          let matchScore = 0;
          for (const qw of queryWords) {
            if (normalizedTitle.includes(qw)) {
              const isSubject = subjectWords.includes(qw);
              matchScore += isSubject ? 6 : (qw.length >= 5 ? 2 : 1);
            }
          }
          // Prefer high-resolution archival photographs over small thumbnails
          if (Math.max(img.width, img.height) >= 900) {
            matchScore += 2;
          }
          // Reject completely unrelated domain topics
          if (/tennis|football|soccer|baseball|wrestling|wedding|celebrity|model|actor|actress|pop_singer/i.test(lowerTitle) && !/tennis|sport/i.test(targetQuery)) {
            matchScore = -10;
          }
          return { img, matchScore };
        })
        .filter(item => item.matchScore > 0);

      // CRITICAL: Do NOT fall back to random unverified images if none matched query words!
      if (!scoredImages.length) {
        console.warn(`[Archival Engine] No Wikimedia images matched query words for "${targetQuery}" — rejecting unverified images.`);
        continue;
      }

      scoredImages.sort((a, b) => b.matchScore - a.matchScore);

      // Select image: sample among top scored candidates to avoid repeating the exact same photo across reels
      const topPool = scoredImages.slice(0, Math.min(scoredImages.length, 3));
      const chosen = (options.index !== undefined && options.index < scoredImages.length)
        ? scoredImages[options.index].img
        : topPool[Math.floor(Math.random() * topPool.length)].img;

      const cacheKey = hashKey(chosen.url);
      const cachePattern = path.join(ARCHIVAL_CACHE_DIR, `wiki-${cacheKey}.jpg`);

      if (fsSync.existsSync(cachePattern) && (await fs.stat(cachePattern)).size > 20000) {
        if (options.usedUrls) options.usedUrls.add(chosen.url);
        if (options.usedTitles) options.usedTitles.add(chosen.title);
        recordVisualUsage({
          assetType: 'archival_image',
          source: 'wikimedia',
          sourceUrl: chosen.url,
          identifier: chosen.title,
          query: targetQuery,
          reelId: options.reelId
        });
        return {
          source: 'wikimedia-commons',
          filePath: cachePattern,
          title: chosen.title,
          mimeType: chosen.mime,
          url: chosen.url
        };
      }

      console.info(`[Archival Engine] 📜 Downloading authentic archival record: "${chosen.title}" (${chosen.width}x${chosen.height})...`);

      const imgResp = await fetch(chosen.url, {
        headers: {
          'User-Agent': 'TheUntoldArchive/1.0 (contact@theuntoldarch.com)'
        },
        signal: AbortSignal.timeout(18000)
      });

      if (!imgResp.ok) continue;

      const arrayBuf = await imgResp.arrayBuffer();
      if (arrayBuf.byteLength < 25000) continue;

      await fs.writeFile(cachePattern, Buffer.from(arrayBuf));
      if (options.usedUrls) options.usedUrls.add(chosen.url);
      if (options.usedTitles) options.usedTitles.add(chosen.title);
      recordVisualUsage({
        assetType: 'archival_image',
        source: 'wikimedia',
        sourceUrl: chosen.url,
        identifier: chosen.title,
        query: targetQuery,
        reelId: options.reelId
      });
      console.info(`[Archival Engine] ✅ Saved authentic archival document (${arrayBuf.byteLength} bytes) -> ${path.basename(cachePattern)}`);

      return {
        source: 'wikimedia-commons',
        filePath: cachePattern,
        title: chosen.title,
        mimeType: chosen.mime,
        url: chosen.url
      };
    } catch (err: any) {
      console.warn(`[Archival Engine] Wikimedia query for "${targetQuery}" failed: ${err?.message || err}`);
    }
  }

  return { source: null, filePath: null };
}

/**
 * Downloads a Wikimedia archival image and renders it into a 1080x1920 3-second vertical video clip
 * using an authentic FFmpeg Ken Burns zoompan filter (alternating zoom-in, zoom-out, and slow pan).
 */
export async function fetchAndAnimateArchivalClip(
  query: string,
  cutDuration: number,
  animIndex: number,
  outputPath: string,
  options?: ArchivalFetchOptions & { topic?: string }
): Promise<{ source: 'wikimedia-commons' | null; videoPath: string | null; title?: string }> {
  const targetEntity = (options?.topic || query || '').split(/[:\-\—\(]/)[0].trim();
  const result = await fetchWikimediaArchivalImage(targetEntity || query, options);
  if (!result?.filePath || !fsSync.existsSync(result.filePath)) {
    return { source: null, videoPath: null };
  }

  const duration = Math.max(1.5, Math.min(cutDuration || 3.0, 10.0));
  const cameraType = Math.abs(animIndex) % 3;

  // Alternating authentic Ken Burns camera animations
  let zoomFilter = '';
  if (cameraType === 0) {
    // Camera 1: Slow Dramatic Zoom-In with Forensic Document Highlighter strip
    zoomFilter = `scale=1200:2133:force_original_aspect_ratio=increase,crop=1200:2133,zoompan=z='min(zoom+0.0015,1.25)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=1080x1920:fps=30,drawbox=x=120:y=880:w=840:h=90:color=0xd4af37@0.22:t=fill,setsar=1`;
  } else if (cameraType === 1) {
    // Camera 2: Slow Revealing Zoom-Out
    zoomFilter = `scale=1200:2133:force_original_aspect_ratio=increase,crop=1200:2133,zoompan=z='max(1.25-0.0015*on,1.0)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=1080x1920:fps=30,setsar=1`;
  } else {
    // Camera 3: Slow Archival Forensic Pan
    zoomFilter = `scale=1280:2276:force_original_aspect_ratio=increase,crop=1280:2276,zoompan=z=1.12:x='if(lte(on,1),(iw-iw/zoom)/2,x+0.8)':y='(ih-ih/zoom)/2':d=1:s=1080x1920:fps=30,setsar=1`;
  }

  await fs.mkdir(path.dirname(outputPath), { recursive: true });

  try {
    console.info(`[Archival Engine] 🎥 Animating archival image "${result.title || query}" (${duration.toFixed(1)}s, Camera ${cameraType + 1})...`);
    await execFileAsync('ffmpeg', [
      '-y',
      '-loop', '1',
      '-i', result.filePath,
      '-t', String(duration),
      '-vf', zoomFilter,
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-crf', '20',
      '-pix_fmt', 'yuv420p',
      '-an',
      outputPath
    ], { maxBuffer: 1024 * 1024 * 8 });

    if (fsSync.existsSync(outputPath) && (await fs.stat(outputPath)).size > 15000) {
      return {
        source: 'wikimedia-commons',
        videoPath: outputPath,
        title: result.title
      };
    }
  } catch (err: any) {
    console.warn(`[Archival Engine] Failed to animate archival image "${result.title}":`, err?.message || err);
  }

  return { source: null, videoPath: null };
}



