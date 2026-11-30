import { supabase } from './supabaseClient';
import { shrinkImage } from './imageTools';

// Saves one small photo for a material in your free Supabase storage.
export async function uploadMaterialPhoto(userId, materialId, file) {
  const blob = await shrinkImage(file, 480, 0.85);
  const path = `${userId}/${materialId}.jpg`;
  const { error } = await supabase.storage.from('material-images').upload(path, blob, { upsert: true, contentType: 'image/jpeg' });
  if (error) throw error;
  const { data } = supabase.storage.from('material-images').getPublicUrl(path);
  const url = `${data.publicUrl}?v=${Date.now()}`;
  const { error: e2 } = await supabase.from('materials').update({ image_url: url }).eq('id', materialId);
  if (e2) throw e2;
  return url;
}
