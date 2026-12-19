export type MediaType = "movie" | "series" | "anime";

export interface StremioExtraProp {
  name: string;
  isRequired?: boolean;
  options?: string[];
  optionsLimit?: number;
}

export interface StremioCatalogDefinition {
  type: MediaType;
  id: string;
  name: string;
  extra?: StremioExtraProp[];
}

export interface StremioManifest {
  id: string;
  version: string;
  name: string;
  description: string;
  logo?: string;
  background?: string;
  resources: Array<
    | string
    | {
        name: string;
        types: MediaType[];
        idPrefixes?: string[];
      }
  >;
  types: MediaType[];
  idPrefixes: string[];
  catalogs: StremioCatalogDefinition[];
  behaviorHints?: {
    adult?: boolean;
    p2p?: boolean;
    configurable?: boolean;
    configurationRequired?: boolean;
  };
}

export interface StremioMetaPreview {
  id: string;
  type: MediaType;
  name: string;
  poster?: string;
  posterShape?: "poster" | "square" | "landscape";
  background?: string;
  logo?: string;
  description?: string;
  releaseInfo?: string;
  imdbRating?: string;
  genres?: string[];
}

export interface StremioVideo {
  id: string;
  title: string;
  released?: string;
  season: number;
  episode: number;
  overview?: string;
  thumbnail?: string;
}

export interface StremioMetaDetail extends StremioMetaPreview {
  runtime?: string;
  cast?: string[];
  director?: string[];
  country?: string;
  language?: string;
  trailers?: Array<{ source: string; type: "Trailer" | "Clip" }>;
  videos?: StremioVideo[];
  links?: Array<{ name: string; category: string; url: string }>;
}

export interface StremioSubtitle {
  id: string;
  url: string;
  lang: string;
}

export interface StremioStream {
  name: string;
  title?: string;
  description?: string;
  url?: string;
  externalUrl?: string;
  subtitles?: StremioSubtitle[];
  behaviorHints?: {
    notWebReady?: boolean;
    bingeGroup?: string;
    filename?: string;
    videoSize?: number;
    proxyHeaders?: {
      request?: Record<string, string>;
      response?: Record<string, string>;
    };
  };
}
