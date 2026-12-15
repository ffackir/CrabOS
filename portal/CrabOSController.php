<?php
namespace App\Http\Controllers;

use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Carbon\CarbonImmutable;

class CrabOSController extends \Illuminate\Routing\Controller
{
    public function index(Request $request)
    {
        if (!auth()->check()) {
            $request->session()->put('url.intended', $request->fullUrl());
            return redirect()->route('seatcore::auth.eve');
        }
        $user = auth()->user();
        abort_unless($user->active, 403);
        $ids = $user->refresh_tokens()->whereNull('deleted_at')->pluck('character_id')->unique()->values()->all();
        $balances = DB::table('character_infos as c')
            ->leftJoin('character_wallet_balances as b','b.character_id','=','c.character_id')
            ->whereIn('c.character_id',$ids)->orderBy('c.name')
            ->get(['c.character_id','c.name','b.balance','b.updated_at']);
        $now = CarbonImmutable::now('UTC');
        $start = $now->subHours(11)->startOfDay()->addHours(11)->subDays(29);
        $events = DB::table('character_wallet_journals')
            ->whereIn('character_id',$ids)->whereBetween('date',[$start,$now])
            ->where('amount','>',0)
            ->whereIn('ref_type',['bounty_prizes','ess_escrow_transfer','market_transaction','contract_price','player_donation'])
            ->where(function($q) use ($ids) {
                $q->where('ref_type','<>','player_donation')
                  ->orWhere(function($q) use ($ids) {
                      $q->whereColumn('second_party_id','character_id')->where('first_party_id','>',0)->whereNotIn('first_party_id',$ids);
                  })->orWhere(function($q) use ($ids) {
                      $q->whereColumn('first_party_id','character_id')->where('second_party_id','>',0)->whereNotIn('second_party_id',$ids);
                  });
            })
            ->selectRaw("character_id, ref_type, DATE_FORMAT(date,'%Y-%m-%d %H:%i') as stamp, SUM(amount) as isk, MAX(updated_at) as synced")
            ->groupBy('character_id','ref_type','stamp')->orderByDesc('stamp')->get();
        return response()->view('crabos', [
            'balances'=>$balances, 'events'=>$events, 'now'=>$now->getTimestamp()*1000,
            'last'=>$events->max('synced'),
        ])->header('Cache-Control','private, no-store')->header('Referrer-Policy','no-referrer');
    }
}
