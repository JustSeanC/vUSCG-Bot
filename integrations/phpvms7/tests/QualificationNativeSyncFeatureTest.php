<?php

namespace Tests\Feature;

use App\Events\AwardAwarded;
use App\Models\Award;
use App\Models\User;
use App\Models\UserAward;
use App\Notifications\Messages\Broadcast\AwardAwarded as NativeAwardAnnouncement;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Event;
use Illuminate\Support\Facades\Notification;
use Illuminate\Support\Str;
use Modules\VuscgCustom\Services\NativeSyncDatabase;
use Tests\TestCase;

final class QualificationNativeSyncFeatureTest extends TestCase
{
    private User $pilot;

    protected function setUp(): void
    {
        parent::setUp();
        $id = getenv('VUSCG_QUAL_TEST_PILOT_PUBLIC_ID');
        if (!app()->environment('testing') || !$id) {
            $this->markTestSkipped('Requires a dedicated isolated phpVMS qualification fixture.');
        }
        $this->pilot = User::query()->where('pilot_id', $id)->firstOrFail();
        config(['vuscg_qualifications.enabled' => true]);
    }

    public function test_native_award_fires_normal_event_once_and_preserves_manual_replacements(): void
    {
        NativeSyncDatabase::run(fn () => $this->verify_native_award_fires_normal_event_once_and_preserves_manual_replacements());
    }

    private function verify_native_award_fires_normal_event_once_and_preserves_manual_replacements(): void
    {
        $mapping = json_decode(config('vuscg_qualifications.awards'), true, 8, JSON_THROW_ON_ERROR);
        $award = $mapping['dlq']['id'];
        $pivot = fn () => DB::table('user_awards')->where(['user_id' => $this->pilot->id, 'award_id' => $award]);
        Event::fake([AwardAwarded::class]);
        DB::beginTransaction();
        try {
            $this->assertFalse($pivot()->exists(), 'Use a new staging pilot without this native award.');
            $grant = $this->event('dlq', 'grant', 'award');
            config(['vuscg_qualifications.enabled' => false]);
            $this->sync($grant);
            $this->assertFalse($pivot()->exists());
            $this->assertDatabaseHas('vuscg_training_qualification_sync', ['event_id' => $grant, 'state' => 'pending']);
            config(['vuscg_qualifications.enabled' => true]);
            $this->sync($grant);
            $this->sync($grant);
            $this->assertSame(1, $pivot()->count());
            $this->assertNotEmpty($pivot()->value('vuscg_qualification_owner'));
            Event::assertDispatchedTimes(AwardAwarded::class, 1);
            Event::assertDispatched(AwardAwarded::class, fn (AwardAwarded $event) =>
                $event->userAward->getConnectionName() === (new UserAward())->getConnectionName());
            // Model an explicit external removal followed by a manual replacement.
            $pivot()->delete();
            DB::table('user_awards')->insert(['user_id' => $this->pilot->id, 'award_id' => $award]);
            $this->sync($this->event('dlq', 'revoke', 'award'));
            $this->assertSame(1, $pivot()->count());
            $this->assertNull($pivot()->value('vuscg_qualification_owner'));
        } finally {
            DB::rollBack();
        }
    }

    public function test_vip_award_uses_the_existing_native_announcement_setting(): void
    {
        $modelConnection = (new UserAward())->getConnectionName();
        config([
            'repository.cache.enabled' => false,
            'vuscg_qualifications.awards' => '{"vip":{"id":21,"name":"VIP Rated"}}',
            'vuscg_qualifications.vip_award_enabled' => false,
        ]);
        Notification::fake();
        $events = [];
        Event::listen(AwardAwarded::class, function (AwardAwarded $event) use (&$events): void {
            $events[] = $event;
        });
        NativeSyncDatabase::run(function () use (&$events, $modelConnection): void {
            $pivot = fn () => UserAward::query()->where(['user_id' => $this->pilot->id, 'award_id' => 21]);
            $setting = 'notifications.discord_award_awarded';
            DB::beginTransaction();
            try {
                $this->assertSame('VIP Rated', Award::query()->findOrFail(21)->name);
                $this->assertFalse($pivot()->exists(), 'Use the dedicated synthetic pilot without the VIP award.');
                $this->updateSetting($setting, '1');
                $this->assertTrue(setting($setting));
                $grant = $this->event('vip', 'grant', 'award', 'instructor_pilot');
                $this->sync($grant);
                $this->assertFalse($pivot()->exists());
                $this->assertDatabaseHas('vuscg_training_qualification_sync', ['event_id' => $grant, 'state' => 'pending']);
                Notification::assertNothingSent();

                config(['vuscg_qualifications.vip_award_enabled' => true]);
                $this->sync($grant);
                $this->sync($grant);
                $this->assertSame(1, $pivot()->count());
                $award = $pivot()->firstOrFail();
                $this->assertNotEmpty($award->vuscg_qualification_owner);
                $this->assertCount(1, $events);
                $this->assertEquals($award->id, $events[0]->userAward->id);
                $this->assertSame($modelConnection, $events[0]->userAward->getConnectionName());
                Notification::assertCount(1);
                Notification::assertSentTo($award, NativeAwardAnnouncement::class,
                    fn (NativeAwardAnnouncement $notice, array $channels) => $channels === ['discord_webhook']
                        && (string) $notice->toArray($award)['user_id'] === (string) $this->pilot->id);

                $this->sync($this->event('vip', 'revoke', 'award'));
                $this->assertFalse($pivot()->exists());
                $this->assertCount(1, $events);
                Notification::assertCount(1);

                $this->updateSetting($setting, '0');
                $this->assertFalse(setting($setting, true));
                $this->sync($this->event('vip', 'grant', 'award', 'instructor_pilot'));
                $this->assertSame(1, $pivot()->count());
                $this->assertCount(2, $events);
                Notification::assertCount(1);
            } finally {
                DB::rollBack();
            }
        });
    }

    public function test_ip_role_requires_enabled_mapping_and_removes_only_owned_role(): void
    {
        NativeSyncDatabase::run(fn () => $this->verify_ip_role_requires_enabled_mapping_and_removes_only_owned_role());
    }

    private function verify_ip_role_requires_enabled_mapping_and_removes_only_owned_role(): void
    {
        $roles = $this->pilot->roles();
        $id = config('vuscg_qualifications.ip_role_id');
        $pivot = fn () => DB::table('role_user')->where([
            'user_id' => $this->pilot->id, 'role_id' => $id, $roles->getMorphType() => $roles->getMorphClass(),
        ]);
        DB::beginTransaction();
        try {
            $this->assertFalse($pivot()->exists(), 'Use a new staging pilot without this native role.');
            config(['vuscg_qualifications.ip_enabled' => false]);
            $grant = $this->event('ip', 'grant', 'ip_role');
            $this->sync($grant);
            $this->assertFalse($pivot()->exists());
            config(['vuscg_qualifications.ip_enabled' => true]);
            DB::table('vuscg_training_qualification_sync')->where('event_id', $grant)->update([
                'next_attempt_at' => DB::raw('UTC_TIMESTAMP()'),
            ]);
            $this->sync($grant);
            $this->assertSame(1, $pivot()->count());
            $this->assertNotEmpty($pivot()->value('vuscg_qualification_owner'));
            $this->sync($this->event('ip', 'revoke', 'ip_role'));
            $this->assertFalse($pivot()->exists());
        } finally {
            DB::rollBack();
        }
    }

    public function test_worker_connection_initializes_strict_mode_and_restores_the_website_connection(): void
    {
        $web = DB::connection();
        $oldMode = $web->selectOne('SELECT @@SESSION.sql_mode AS mode', [], false)->mode;
        $web->statement("SET SESSION sql_mode = ''");
        try {
            NativeSyncDatabase::run(function () use ($web): void {
                $sync = DB::connection();
                $this->assertNotSame($web, $sync);
                $inspect = 'SELECT CONNECTION_ID() AS id, @@SESSION.sql_mode AS mode';
                $first = $sync->selectOne($inspect);
                $this->assertContains('STRICT_TRANS_TABLES', explode(',', $first->mode));
                $this->assertEquals($first, $sync->selectOne($inspect, [], false));

                DB::reconnect();
                $replacement = $sync->selectOne($inspect);
                $this->assertNotSame((string) $first->id, (string) $replacement->id);
                $this->assertContains('STRICT_TRANS_TABLES', explode(',', $replacement->mode));
                $this->assertSame('', $web->selectOne($inspect, [], false)->mode);
            });
            $this->assertSame($web, DB::connection());
            $this->assertSame('', $web->selectOne('SELECT @@SESSION.sql_mode AS mode', [], false)->mode);
        } finally {
            $web->statement('SET SESSION sql_mode = ?', [$oldMode]);
        }
    }

    private function sync(string $id): void
    {
        $this->artisan('vuscg:sync-qualifications', ['--event' => $id])->assertExitCode(0);
    }

    private function event(string $qualification, string $action, string $target, string $role = 'command_staff'): string
    {
        $id = (string) Str::uuid();
        $identity = ['user_id' => $this->pilot->id, 'qualification_id' => $qualification, 'program_id' => ''];
        DB::table('vuscg_training_qualification_events')->insert($identity + [
            'event_id' => $id, 'public_pilot_id' => $this->pilot->pilot_id, 'action' => $action,
            'effective_date' => DB::raw('UTC_DATE()'), 'reviewer_user_id' => $this->pilot->id,
            'reviewer_pilot_id' => $this->pilot->pilot_id, 'reviewer_discord_id' => '123456789012345678',
            'reviewer_role' => $role, 'reason' => 'Automated staging fixture',
            'created_at' => DB::raw('UTC_TIMESTAMP()'), 'interaction_id' => (string) random_int(100000000000000000, 999999999999999999),
        ]);
        DB::table('vuscg_training_qualification_status')->updateOrInsert($identity, [
            'active' => $action === 'grant', 'last_event_id' => $id,
        ]);
        DB::table('vuscg_training_qualification_sync')->insert([
            'event_id' => $id, 'target' => $target, 'next_attempt_at' => DB::raw('UTC_TIMESTAMP()'),
        ]);
        return $id;
    }
}
