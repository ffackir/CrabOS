<?php
use Illuminate\Support\Facades\Route;
use App\Http\Controllers\CrabOSController;
Route::middleware(['web'])->get('/crabos',[CrabOSController::class,'index'])->name('crabos.index');
