-- Siết quyền bảng players và scores. CHƯA CHẠY: chỉ chạy khi chủ dự án đồng ý.
-- Thứ tự: 1) đặt SUPABASE_SERVICE_ROLE_KEY cho backend, 2) kiểm tra đăng nhập chạy, 3) chạy tệp này.
-- Trước: ai có khóa công khai cũng đọc được mật khẩu đã băm và sửa được mọi tài khoản, mọi điểm.
BEGIN;
DROP POLICY IF EXISTS "Anyone can insert players" ON players;
DROP POLICY IF EXISTS "Anyone can view players"   ON players;
DROP POLICY IF EXISTS "Anyone can update players" ON players;
DROP POLICY IF EXISTS "Anyone can update scores"  ON scores;
DROP POLICY IF EXISTS "Anyone can insert scores"  ON scores;
-- bảng điểm vẫn cho mọi người xem ("Anyone can view scores"), việc ghi chỉ còn đi qua backend
ALTER TABLE scores DROP CONSTRAINT IF EXISTS scores_score_range;
ALTER TABLE scores ADD CONSTRAINT scores_score_range CHECK (score BETWEEN 0 AND 100000) NOT VALID;
COMMIT;
