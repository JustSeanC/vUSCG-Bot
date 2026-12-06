<?php
// Merge this group into the existing VuscgCustom API routes under the established module prefix.
\Illuminate\Support\Facades\Route::prefix('discord-flight')->middleware('throttle:30,1')->group(function () {
    \Illuminate\Support\Facades\Route::post('/manual', [\Modules\VuscgCustom\Http\Controllers\Api\DiscordFlightController::class, 'manual']);
    \Illuminate\Support\Facades\Route::post('/manual/status', [\Modules\VuscgCustom\Http\Controllers\Api\DiscordFlightController::class, 'manualStatus']);
    \Illuminate\Support\Facades\Route::post('/move', [\Modules\VuscgCustom\Http\Controllers\Api\DiscordFlightController::class, 'move']);
    \Illuminate\Support\Facades\Route::post('/move/status', [\Modules\VuscgCustom\Http\Controllers\Api\DiscordFlightController::class, 'moveStatus']);
    \Illuminate\Support\Facades\Route::post('/location', [\Modules\VuscgCustom\Http\Controllers\Api\DiscordFlightController::class, 'location']);
});
