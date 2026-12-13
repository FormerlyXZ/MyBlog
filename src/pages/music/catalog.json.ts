import { MUSIC, toClientMusic } from '../../utils/music';

// Worker 从发布后的静态目录核对歌曲和下载权限，不接受客户端指定的 R2 路径。
export function GET() {
  return Response.json(toClientMusic(MUSIC).playlists.flatMap((playlist) => playlist.songs));
}
